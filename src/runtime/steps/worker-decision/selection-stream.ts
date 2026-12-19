import type { StreamRepetitionPolicy } from "../../model/stream-array-repetition.js";
import type { WorkerDecision, WorkerDecisionPhase, WorkerDecisionValidationIssue } from "./contracts.js";
import type { WorkerCapabilityDescriptor } from "../../orchestration/worker-capabilities/index.js";
import { parseCapabilityInvocation } from "./parser/capability-invocation-validation.js";

type SelectionInput = Readonly<{
  diagnostic: { decisionPhase: WorkerDecisionPhase };
  allowedActions: readonly WorkerDecision["action"][];
  availableCapabilities: readonly WorkerCapabilityDescriptor[];
}>;

/** Intents are presentation only. Controls chosen later can distinguish identical selections. */
function hasBoundSelectionTarget(
  record: Readonly<Record<string, unknown>>,
  availableCapabilities: readonly WorkerCapabilityDescriptor[],
): boolean {
  const issues: WorkerDecisionValidationIssue[] = [];
  const { selectedCapability, controlsPartition, selectionControls } = parseCapabilityInvocation({
    record, availableCapabilities, path: "invocations", includesActionKey: false,
    observationOnly: true, executionRequiresPendingInvocation: false, decisionPhase: "capability_selection",
    pendingInvocation: undefined, pendingSlotId: undefined,
  }, issues);
  if (issues.length || !selectedCapability || !controlsPartition || !selectionControls) return false;
  if (controlsPartition.remainingSchema.required.length > 0) return false;
  const targets = selectedCapability.runtimePathControlIds ?? [];
  if (targets.length === 0) return Object.keys(controlsPartition.remainingSchema.properties).length === 0;
  return targets.every(id => {
    const value = selectionControls[id];
    return typeof value === "string" && value.trim().length > 0;
  });
}

export function workerSelectionStreamPolicy(
  input: SelectionInput,
  shape: "direct" | "fused",
): StreamRepetitionPolicy | undefined {
  if (input.diagnostic.decisionPhase !== "capability_selection") return undefined;
  if (!input.allowedActions.includes("invoke_capabilities")) return undefined;
  return {
    arrayPath: shape === "fused" ? ["decision", "selection", "invocations"] : ["decision", "invocations"],
    hasBoundTarget: item => hasBoundSelectionTarget(item, input.availableCapabilities),
  };
}
