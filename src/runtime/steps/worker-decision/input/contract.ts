import { canBatchDelegatedOperation } from "../../../capabilities/core-tool-contracts.js";
import { canOfferWorkerCapabilityBatchSelection, type WorkerCapabilityDescriptor } from "../../../orchestration/worker-capabilities/index.js";
import { projectCapabilityAffordances } from "../../capability-affordances.js";
import { projectWorkerCapabilitySelectionCatalog } from "../capability-catalog.js";
import { normalizeWorkerCapabilitySelectionRejection } from "../capability-selection-rejection.js";
import { WORKER_DECISION_ACTIONS } from "../contracts.js";
import { prepareWorkerControlRepair } from "../control-repair.js";
import { createWorkerDecisionFormat } from "../format.js";
import { resolveWorkerDecisionAllowedActions } from "./action-policy.js";
import type {
  PreparedWorkerCapabilitySelection,
  PreparedWorkerDecisionContract,
  WorkerDecisionCapabilityResumeSource,
  WorkerDecisionCapabilitySource,
  WorkerDecisionInputOptions,
  WorkerDecisionInputRequest,
  WorkerSelectedCapabilityBatchExecution,
  WorkerSelectedCapabilityExecution,
} from "./types.js";

export function prepareWorkerDecisionContract(
  params: Readonly<{
    options: WorkerDecisionInputOptions;
    contextCompactionStore?: WorkerDecisionInputRequest["contextCompactionStore"];
    projectedCapabilities: readonly WorkerCapabilityDescriptor[];
    eligibleSessionArtifactPaths: readonly string[];
    canonicalSource:
      | WorkerDecisionCapabilitySource
      | WorkerDecisionCapabilityResumeSource
      | undefined;
    capabilitySelection: PreparedWorkerCapabilitySelection;
  }>,
): PreparedWorkerDecisionContract {
  const {
    capabilities,
    selectedCapabilityExecution,
    selectedCapabilityBatchExecution,
    pendingCapabilitySelection,
    pendingCapabilityBatchSelection,
    executionPending: capabilityExecutionPending,
  } = params.capabilitySelection;
  const availableCapabilityIds = Object.freeze(
    capabilities.map((descriptor) => descriptor.capabilityId),
  );
  const availableCapabilityAffordances =
    projectCapabilityAffordances(capabilities);
  const capabilitiesAvailable = capabilities.length > 0;
  const sessionArtifactPathSelectionDeferred =
    !capabilityExecutionPending &&
    params.eligibleSessionArtifactPaths.length > 0 &&
    runtimePathSelectionWasDeferred(
      params.options.capabilitySource?.binding.capabilities,
      params.projectedCapabilities,
    );
  const capabilitySelectionRejection =
    !capabilityExecutionPending && params.options.capabilitySelectionRejection
      ? normalizeWorkerCapabilitySelectionRejection(
          params.options.capabilitySelectionRejection,
          params.projectedCapabilities.map(({ capabilityId }) => capabilityId),
        )
      : undefined;
  const selectionCatalog =
    projectWorkerCapabilitySelectionCatalog(capabilities);
  const capabilityCatalogProjection = capabilityExecutionPending
    ? ("flat" as const)
    : selectionCatalog.kind;
  const capabilityPromptPayload = capabilityExecutionPending
    ? Object.freeze({ availableCapabilities: availableCapabilityAffordances })
    : selectionCatalog.promptPayload;
  const canInvokeSingleCapability =
    capabilitiesAvailable && !selectedCapabilityBatchExecution;
  const remainingCapabilityExecutions = params.canonicalSource
    ? params.canonicalSource.head.policy.limits.maxCapabilityExecutions -
      params.canonicalSource.head.state.capabilityExecutions.length
    : 0;
  const maxBatchCapabilityExecutions = resolveMaxBatchCapabilityExecutions({
    selectedCapabilityExecution,
    selectedCapabilityBatchExecution,
    remainingCapabilityExecutions,
    selectionReopened: capabilitySelectionRejection !== undefined,
  });
  const canInvokeCapabilityBatch =
    maxBatchCapabilityExecutions >= 2 && canOfferWorkerCapabilityBatchSelection(capabilities.filter(canBatchDelegatedOperation));
  const allowedActions = resolveWorkerDecisionAllowedActions({
    capabilityExecutionPending,
    capabilitySelectionRejectionPresent: capabilitySelectionRejection !== undefined,
    canInvokeSingleCapability,
    canInvokeCapabilityBatch,
    evidenceAssessmentRequiresExecution:
      params.options.evidenceAssessment?.decision.requiresExecution,
  });
  const controlRepair = prepareWorkerControlRepair(
    params.options, params.capabilitySelection, params.contextCompactionStore,
  );
  const format = createWorkerDecisionFormat({
    controlRepair: pendingCapabilitySelection ? controlRepair : undefined,
    capabilities,
    maxBatchCapabilityExecutions,
    allowSingleCapabilityInvocation: !selectedCapabilityBatchExecution,
    allowReturnResult: allowedActions.includes(WORKER_DECISION_ACTIONS[0]),
    ...(pendingCapabilitySelection ? { pendingCapabilitySelection } : {}),
    ...(pendingCapabilityBatchSelection
      ? {
          pendingCapabilityBatchSelection,
        }
      : {}),
  });

  return Object.freeze({
    ...(controlRepair ? { controlRepair } : {}),
    availableCapabilityIds,
    availableCapabilityAffordances,
    capabilitiesAvailable,
    sessionArtifactPathSelectionDeferred,
    capabilitySelectionRejection,
    selectionCatalog,
    capabilityCatalogProjection,
    capabilityPromptPayload,
    allowedActions,
    maxBatchCapabilityExecutions,
    format,
  });
}

function resolveMaxBatchCapabilityExecutions(
  params: Readonly<{
    selectedCapabilityExecution?: WorkerSelectedCapabilityExecution;
    selectedCapabilityBatchExecution?: WorkerSelectedCapabilityBatchExecution;
    remainingCapabilityExecutions: number;
    selectionReopened: boolean;
  }>,
): number {
  if (params.selectedCapabilityExecution) return 0;
  if (params.selectedCapabilityBatchExecution) {
    return params.selectedCapabilityBatchExecution.invocations.length;
  }
  const remaining = Math.max(0, params.remainingCapabilityExecutions);
  // Only the reopened selection is limited. Execution and later activations use the ledger budget.
  return params.selectionReopened ? Math.min(1, remaining) : remaining;
}

function runtimePathSelectionWasDeferred(
  sourceCapabilities: readonly WorkerCapabilityDescriptor[] | undefined,
  effectiveCapabilities: readonly WorkerCapabilityDescriptor[],
): boolean {
  if (!sourceCapabilities) return false;
  return sourceCapabilities.some((source) => {
    const effective = effectiveCapabilities.find(
      ({ capabilityId }) => capabilityId === source.capabilityId,
    );
    if (!effective) return false;
    const effectiveSelectionControlIds = new Set(
      effective.selectionControlIds ?? [],
    );
    const runtimePathControlIds = new Set(source.runtimePathControlIds ?? []);
    return (source.selectionControlIds ?? []).some(
      (controlId) =>
        runtimePathControlIds.has(controlId) &&
        !effectiveSelectionControlIds.has(controlId),
    );
  });
}
