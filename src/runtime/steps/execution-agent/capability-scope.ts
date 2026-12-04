import {
  projectCapabilityCatalogGroups,
  projectCapabilityScope,
  type CapabilityCatalogGroup,
  type CapabilityDescriptor,
} from "../../orchestration/capability-adapters/index.js";
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import {
  resolveRequestWorkerCapabilities,
  type RequestExecutionScope,
} from "../../request/execution-scope.js";
import {
  partitionCapabilityDetail,
  readCapabilityWorkingSet,
  type CapabilityWorkingSet,
} from "./capability-working-set.js";

/** One decision-local capability offer shared by guidance loading and input. */
export type ExecutionCapabilityScope = Readonly<{
  /** Capabilities offered with full detail; the only ones a decision can invoke. */
  capabilities: readonly CapabilityDescriptor[];
  /** Every capability the canonical scope authorizes, whatever detail it carries. */
  authorizedCapabilities: readonly CapabilityDescriptor[];
  /** Authorized capabilities offered by ID and summary for load_capabilities. */
  loadableCapabilities: readonly CapabilityDescriptor[];
  /** Authorized capabilities whose detail cannot fit the scope budget even alone. */
  unfitCapabilityIds: readonly string[];
  workingSet: CapabilityWorkingSet | undefined;
  capabilityCatalogGroups: readonly CapabilityCatalogGroup[];
  activeCapabilityCatalogGroupIds: readonly string[] | null;
  knownGroupIds: readonly string[];
  remainingExecutions: number;
  capabilityScopeAction: "open" | "extend" | null;
}>;

export function resolveExecutionCapabilityScope(
  request: RequestExecutionScope,
  options: Readonly<{
    head: RoleCallLedgerHead;
    call: RoleCallFrame;
    /** A candidate working set to project instead of the recorded one. */
    capabilityWorkingSet?: CapabilityWorkingSet;
  }>,
): ExecutionCapabilityScope {
  assertExecutionAgentCanonicalSource(request, options.head, options.call);
  const allCapabilities =
    resolveRequestWorkerCapabilities(request).provider.getDescriptors();
  const capabilityCatalogGroups = projectCapabilityCatalogGroups(allCapabilities);
  const workingSet = options.capabilityWorkingSet
    ?? readCapabilityWorkingSet(request, options.call.callId);
  const activeCapabilityCatalogGroupIds = options.call.workerCapabilityScope
    ? Object.freeze([...options.call.workerCapabilityScope.catalogGroupIds])
    : null;
  const remainingExecutions =
    options.head.policy.limits.maxCapabilityExecutions -
    options.head.state.capabilityExecutions.length;
  const authorizedCapabilities = canOfferScopedCapabilities(
    activeCapabilityCatalogGroupIds,
    remainingExecutions,
  )
    ? projectCapabilityScope({
        entries: allCapabilities,
        scope: options.call.workerCapabilityScope,
        descriptorOf: (entry) => entry,
      }).entries
    : Object.freeze([]);
  const detail = partitionCapabilityDetail(authorizedCapabilities, workingSet);
  const knownGroupIds = Object.freeze(
    capabilityCatalogGroups.map(({ groupId }) => groupId),
  );
  return Object.freeze({
    capabilities: detail.loaded,
    authorizedCapabilities,
    loadableCapabilities: detail.loadable,
    unfitCapabilityIds: detail.unfitCapabilityIds,
    workingSet,
    capabilityCatalogGroups,
    activeCapabilityCatalogGroupIds,
    knownGroupIds,
    remainingExecutions,
    capabilityScopeAction: resolveCapabilityScopeAction(
      activeCapabilityCatalogGroupIds,
      knownGroupIds,
      remainingExecutions,
    ),
  });
}

/**
 * Stable provider schema follows explicit scope and load transitions, never
 * live execution limits.
 */
export function resolveExecutionSchemaCapabilities(
  request: RequestExecutionScope,
  call: RoleCallFrame,
  workingSet: CapabilityWorkingSet | undefined,
): readonly CapabilityDescriptor[] {
  if (call.workerCapabilityScope === undefined) return Object.freeze([]);
  const authorized = projectCapabilityScope({
    entries: resolveRequestWorkerCapabilities(request).provider.getDescriptors(),
    scope: call.workerCapabilityScope,
    descriptorOf: (entry) => entry,
  }).entries;
  return partitionCapabilityDetail(authorized, workingSet).loaded;
}

export function assertExecutionAgentCanonicalSource(
  request: RequestExecutionScope,
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): void {
  if (
    head.state.requestId !== request.requestId ||
    head.state.phase !== "running" ||
    head.state.rootCallId !== call.callId ||
    head.state.activeCallId !== call.callId ||
    call.parentCallId !== null ||
    call.status !== "active"
  ) {
    throw new Error("execution_agent_head_invalid");
  }
}

function canOfferScopedCapabilities(
  activeGroupIds: readonly string[] | null,
  remainingExecutions: number,
): boolean {
  if (activeGroupIds === null) return false;
  return remainingExecutions > 0;
}

function resolveCapabilityScopeAction(
  activeGroupIds: readonly string[] | null,
  knownGroupIds: readonly string[],
  remainingExecutions: number,
): "open" | "extend" | null {
  if (remainingExecutions <= 0) return null;
  if (knownGroupIds.length === 0) return null;
  if (activeGroupIds === null) return "open";
  if (knownGroupIds.some((groupId) => !activeGroupIds.includes(groupId)))
    return "extend";
  return null;
}
