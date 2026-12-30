import type { WorkerOperationSelection } from "./contracts.js";
import type { PreparedWorkerCapabilitySelection, WorkerDecisionInputOptions } from "./input/types.js";

/** The immediate single-operation continuation already has a validated identity and intent. */
export type DirectWorkerRepair = Readonly<{
  executionId: string;
  selection: WorkerOperationSelection;
  reusableFields: readonly string[];
}>;

export function prepareDirectWorkerRepair(
  options: WorkerDecisionInputOptions,
  selection: PreparedWorkerCapabilitySelection,
): DirectWorkerRepair | undefined {
  if (selection.executionPending || options.capabilitySelectionRejection || options.evidenceAssessment) return;
  const resume = options.capabilityResume;
  if (!resume || !("executionId" in resume)) return;
  const { executionId, head } = resume;
  if (head !== options.capabilitySource?.head) return;
  const failed = head.state.capabilityExecutions.find(item => item.executionId === executionId);
  if (!failed?.intent || failed.callId !== options.call.callId || failed.outcome !== "failed") return;
  const capabilityId = failed.capabilityId;
  const capability = selection.capabilities.find(item => item.capabilityId === capabilityId);
  const action = options.requestToolResults.results.find(row => row.executionId === executionId)?.acceptedAction;
  if (!capability || !action) return;
  const fixed = new Set(capability.selectionControlIds);
  const controls = Object.entries(action.controls);
  const selectionControls = Object.fromEntries(controls.filter(([key]) => fixed.has(key)));
  return Object.freeze({
    executionId,
    selection: Object.freeze({
      capabilityId, intent: failed.intent,
      ...(fixed.size ? { selectionControls: Object.freeze(selectionControls) } : {}),
    }),
    reusableFields: Object.freeze(Object.keys(action.controls).filter(key => !fixed.has(key))),
  });
}
