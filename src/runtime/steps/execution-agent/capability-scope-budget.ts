import { resolveRequestBudgetInputTokens } from "../../context/request-context-budget.js";
import { createModelContextAssessment } from "../../model/model-context-assessment.js";
import { resolveModelContextAdmission } from "../../model/model-context-budget.js";
import { traceDebug } from "../../observability/debug-logger.js";
import {
  resolveRequestWorkerCapabilities,
  type RequestExecutionScope,
} from "../../request/execution-scope.js";
import { resolveExecutionCapabilityScope } from "./capability-scope.js";
import {
  readCapabilityWorkingSet,
  recordCapabilityWorkingSet,
  type CapabilityWorkingSet,
} from "./capability-working-set.js";
import { EXECUTION_AGENT_DECISION_MODEL_STEP } from "./contracts.js";
import { buildExecutionAgentInput } from "./input.js";
import { loadExecutionObservationGuidance } from "./observation-guidance.js";

/**
 * Scope-bound decision context (schema variants, catalog entries and capability
 * guidance) cannot be compacted, so its full detail may use at most this share
 * of the decision model's context window. Capabilities beyond it stay in scope
 * and are offered for loading by ID and summary.
 */
export const EXECUTION_CAPABILITY_SCOPE_CONTEXT_WINDOW_SHARE = 0.3;

export type ScopeBudgetOptions = Parameters<typeof buildExecutionAgentInput>[1];

export type CapabilityScopeAdmission = Readonly<{
  admittedGroupIds: readonly string[];
  deferredGroupIds: readonly string[];
}>;

/** A candidate projection: the catalog-group scope and the capabilities carrying full detail. */
export type CapabilityScopeCandidate = Readonly<{
  catalogGroupIds: readonly string[];
  workingSet: CapabilityWorkingSet;
}>;

/**
 * Before each decision, admits the committed scope groups not yet evaluated:
 * whole, in scope order, while their full detail fits the scope budget. A
 * group that does not fit stays in scope, and its capabilities become
 * loadable. A resumed request evaluates its whole scope this way.
 */
export async function prepareCapabilityWorkingSet(
  request: RequestExecutionScope,
  options: ScopeBudgetOptions,
): Promise<void> {
  const scopeGroupIds = options.call.workerCapabilityScope?.catalogGroupIds;
  if (scopeGroupIds === undefined) return;
  const current = readCapabilityWorkingSet(request, options.call.callId);
  const evaluated = new Set(current?.evaluatedCatalogGroupIds ?? []);
  const unevaluatedGroupIds = scopeGroupIds.filter((groupId) => !evaluated.has(groupId));
  if (unevaluatedGroupIds.length === 0) return;
  await admitWholeCapabilityGroups(request, options, { scopeGroupIds, requestedGroupIds: unevaluatedGroupIds, current });
}

/** Admits requested groups in their requested order while the measured scope stays within budget. */
export async function selectCapabilityGroupsWithinBudget(params: Readonly<{
  requestedGroupIds: readonly string[];
  budgetTokens: number;
  /** Tokens the scope would use with these groups loaded whole. */
  measureScopeTokens(admittedGroupIds: readonly string[]): Promise<number>;
}>): Promise<CapabilityScopeAdmission> {
  const fitsBudget = async (groupIds: readonly string[]) =>
    (await params.measureScopeTokens(groupIds)) <= params.budgetTokens;
  if (await fitsBudget(params.requestedGroupIds)) {
    return Object.freeze({ admittedGroupIds: params.requestedGroupIds, deferredGroupIds: Object.freeze([]) });
  }
  const admittedGroupIds: string[] = [];
  const deferredGroupIds: string[] = [];
  for (const groupId of params.requestedGroupIds) {
    const target = (await fitsBudget([...admittedGroupIds, groupId])) ? admittedGroupIds : deferredGroupIds;
    target.push(groupId);
  }
  return Object.freeze({
    admittedGroupIds: Object.freeze(admittedGroupIds),
    deferredGroupIds: Object.freeze(deferredGroupIds),
  });
}

export function resolveCapabilityScopeBudgetTokens(request: RequestExecutionScope): number {
  const { budget } = resolveDecisionAdmission(request);
  return Math.floor(budget.contextWindowTokens * EXECUTION_CAPABILITY_SCOPE_CONTEXT_WINDOW_SHARE);
}

/**
 * Scope tokens are the difference between the next decision input with the
 * candidate projection and the same input with the scope closed, in the unit
 * admission uses. Each distinct candidate is measured once.
 */
export function createScopeTokenMeasurement(request: RequestExecutionScope, options: ScopeBudgetOptions) {
  const measured = new Map<string, Promise<number>>();
  const measureInputTokens = (candidate: CapabilityScopeCandidate | undefined) => {
    const key = JSON.stringify(candidate ?? null);
    const pending = measured.get(key) ?? measureDecisionInputTokens(request, options, candidate);
    measured.set(key, pending);
    return pending;
  };
  return async (candidate: CapabilityScopeCandidate) => {
    const [scoped, closed] = await Promise.all([
      measureInputTokens(candidate),
      measureInputTokens(undefined),
    ]);
    return Math.max(0, scoped - closed);
  };
}

/** Capability IDs that the given catalog groups contain, in registry order. */
export function resolveCapabilityIdsOfGroups(
  request: RequestExecutionScope,
  groupIds: readonly string[],
): readonly string[] {
  const groups = new Set(groupIds);
  return resolveRequestWorkerCapabilities(request).provider.getDescriptors()
    .filter((descriptor) => (descriptor.catalogGroups ?? ["other"]).some((groupId) => groups.has(groupId)))
    .map(({ capabilityId }) => capabilityId);
}

async function admitWholeCapabilityGroups(
  request: RequestExecutionScope,
  options: ScopeBudgetOptions,
  params: Readonly<{
    scopeGroupIds: readonly string[];
    requestedGroupIds: readonly string[];
    current: CapabilityWorkingSet | undefined;
  }>,
): Promise<void> {
  const budgetTokens = resolveCapabilityScopeBudgetTokens(request);
  const measureScopeTokens = createScopeTokenMeasurement(request, options);
  const workingSetWith = (groupIds: readonly string[]): CapabilityWorkingSet => Object.freeze({
    callId: options.call.callId,
    evaluatedCatalogGroupIds: params.scopeGroupIds,
    loadedCapabilityIds: [...(params.current?.loadedCapabilityIds ?? []), ...resolveCapabilityIdsOfGroups(request, groupIds)],
    unfitCapabilityIds: params.current?.unfitCapabilityIds ?? [],
    loadedByPreviousDecision: params.current?.loadedByPreviousDecision ?? false,
  });
  const admission = await selectCapabilityGroupsWithinBudget({
    requestedGroupIds: params.requestedGroupIds,
    budgetTokens,
    measureScopeTokens: (groupIds) =>
      measureScopeTokens({ catalogGroupIds: params.scopeGroupIds, workingSet: workingSetWith(groupIds) }),
  });
  // The working set follows the committed scope, so steering that arrives meanwhile does not invalidate it.
  recordCapabilityWorkingSet(request, workingSetWith(admission.admittedGroupIds));
  traceDebug("runtime.execution-agent", "capability_scope.budget", {
    requestId: request.requestId, callId: options.call.callId, budgetTokens, ...admission,
  });
}

async function measureDecisionInputTokens(
  request: RequestExecutionScope,
  options: ScopeBudgetOptions,
  candidate: CapabilityScopeCandidate | undefined,
): Promise<number> {
  const scoped = { ...options, call: projectCallWithScope(options.call, candidate?.catalogGroupIds ?? []) };
  const capabilityScope = resolveExecutionCapabilityScope(request, {
    ...scoped, ...(candidate ? { capabilityWorkingSet: candidate.workingSet } : {}),
  });
  const observationGuidance = await loadExecutionObservationGuidance(request, capabilityScope);
  const input = buildExecutionAgentInput(request, { ...scoped, capabilityScope, observationGuidance });
  // Optional discovery is admitted against headroom that the scope itself consumes. Counting it in
  // only one of the compared inputs would credit its tokens to the scope, so neither input carries it.
  const messages = input.basketCandidates?.remove(input.messages) ?? input.messages;
  const cacheBoundary = input.promptCacheBoundaryBeforeMessage;
  const { assess } = createModelContextAssessment({
    request,
    params: {
      modelStep: input.modelStep, format: input.format,
      ...(cacheBoundary && messages.includes(cacheBoundary) ? { promptCacheBoundaryBeforeMessage: cacheBoundary } : {}),
    },
    admission: resolveDecisionAdmission(request, input.format),
    assertCurrent: () => request.abortSignal.throwIfAborted(),
  });
  return resolveRequestBudgetInputTokens((await assess(messages)).budget);
}

function projectCallWithScope(
  call: ScopeBudgetOptions["call"],
  catalogGroupIds: readonly string[],
): ScopeBudgetOptions["call"] {
  const { workerCapabilityScope: _activeScope, ...closedCall } = call;
  if (catalogGroupIds.length === 0) return closedCall;
  return { ...closedCall, workerCapabilityScope: Object.freeze({ catalogGroupIds: Object.freeze([...new Set(catalogGroupIds)]) }) };
}

function resolveDecisionAdmission(
  request: RequestExecutionScope,
  requestFormat?: ReturnType<typeof buildExecutionAgentInput>["format"],
) {
  return resolveModelContextAdmission({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: EXECUTION_AGENT_DECISION_MODEL_STEP,
    ...(request.reasoningPreference ? { reasoningPreference: request.reasoningPreference } : {}),
    ...(request.modelPreference ? { modelPreference: request.modelPreference } : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
    ...(requestFormat ? { requestFormat } : {}),
  });
}
