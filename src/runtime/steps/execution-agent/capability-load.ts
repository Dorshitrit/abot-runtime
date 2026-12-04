import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { traceDebug } from "../../observability/debug-logger.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import {
  createScopeTokenMeasurement,
  resolveCapabilityScopeBudgetTokens,
  type ScopeBudgetOptions,
} from "./capability-scope-budget.js";
import {
  readCapabilityWorkingSet,
  recordCapabilityWorkingSet,
  type CapabilityWorkingSet,
} from "./capability-working-set.js";
import type { ExecutionAgentLoadCapabilitiesDecision } from "./contracts.js";

type LoadPlacement = Readonly<{ loadedCapabilityIds: readonly string[] } | { loadedCapabilityIds?: undefined }>;

/**
 * Applies an accepted load_capabilities decision to the working set. Requested
 * capabilities are admitted in order. To make room, the least recently used
 * loaded capabilities that this load did not request are unloaded; they stay
 * loadable. A requested capability whose detail does not fit even alone is
 * recorded as unfit. The next decision cannot load again.
 */
export async function applyCapabilityLoad(
  request: RequestExecutionScope,
  options: ScopeBudgetOptions,
  decision: ExecutionAgentLoadCapabilitiesDecision,
): Promise<void> {
  const current = readCapabilityWorkingSet(request, options.call.callId);
  const catalogGroupIds = options.call.workerCapabilityScope?.catalogGroupIds;
  if (!current || !catalogGroupIds) throw new Error("execution_capability_load_scope_missing");
  const budgetTokens = resolveCapabilityScopeBudgetTokens(request);
  const measureScopeTokens = createScopeTokenMeasurement(request, options);
  const fitsBudget = async (loadedCapabilityIds: readonly string[]) => (await measureScopeTokens({
    catalogGroupIds,
    workingSet: { ...current, loadedCapabilityIds, loadedByPreviousDecision: false },
  })) <= budgetTokens;
  let loadedCapabilityIds = current.loadedCapabilityIds;
  const admittedCapabilityIds: string[] = [];
  const unfitCapabilityIds = [...current.unfitCapabilityIds];
  for (const capabilityId of decision.capabilityIds) {
    const placement = await placeCapability({
      capabilityId, loadedCapabilityIds, protectedCapabilityIds: [...admittedCapabilityIds, capabilityId], fitsBudget,
    });
    if (placement.loadedCapabilityIds) {
      loadedCapabilityIds = placement.loadedCapabilityIds;
      admittedCapabilityIds.push(capabilityId);
      continue;
    }
    // Alone means every capability this load did not request was already unloaded.
    if (admittedCapabilityIds.length === 0) unfitCapabilityIds.push(capabilityId);
  }
  // Measurement is asynchronous. A decision superseded by steering must not change the working set.
  assertBoundModelStepSteeringCurrent(
    resolveRequestSteeringInbox(request.requestSteering), options.steeringSnapshot.version,
  );
  const next: CapabilityWorkingSet = {
    callId: current.callId, evaluatedCatalogGroupIds: current.evaluatedCatalogGroupIds,
    loadedCapabilityIds, unfitCapabilityIds, loadedByPreviousDecision: true,
  };
  recordCapabilityWorkingSet(request, next);
  traceDebug("runtime.execution-agent", "capability_scope.load", {
    requestId: request.requestId, callId: options.call.callId, budgetTokens,
    requestedCapabilityIds: decision.capabilityIds, admittedCapabilityIds,
    unloadedCapabilityIds: current.loadedCapabilityIds.filter((capabilityId) => !loadedCapabilityIds.includes(capabilityId)),
    unfitCapabilityIds: unfitCapabilityIds.filter((capabilityId) => !current.unfitCapabilityIds.includes(capabilityId)),
  });
}

/**
 * Adds one capability, unloading the fewest least recently used unprotected
 * capabilities that make it fit. Unloading more never adds tokens, so the
 * smallest sufficient count is found by bisection.
 */
async function placeCapability(params: Readonly<{
  capabilityId: string;
  loadedCapabilityIds: readonly string[];
  protectedCapabilityIds: readonly string[];
  fitsBudget(loadedCapabilityIds: readonly string[]): Promise<boolean>;
}>): Promise<LoadPlacement> {
  const protectedIds = new Set(params.protectedCapabilityIds);
  const evictable = params.loadedCapabilityIds.filter((capabilityId) => !protectedIds.has(capabilityId));
  const withEvicted = (count: number) => {
    const evicted = new Set(evictable.slice(0, count));
    return [...params.loadedCapabilityIds.filter((capabilityId) => !evicted.has(capabilityId)), params.capabilityId];
  };
  if (!(await params.fitsBudget(withEvicted(evictable.length)))) return Object.freeze({});
  let low = 0;
  let high = evictable.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await params.fitsBudget(withEvicted(middle))) high = middle;
    else low = middle + 1;
  }
  return Object.freeze({ loadedCapabilityIds: Object.freeze(withEvicted(low)) });
}
