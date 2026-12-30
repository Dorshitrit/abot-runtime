import type { ToolControlsReference, ToolAvailabilitySource } from "../../capabilities/tool-availability.js";
import type { ModelStepContextCompactionController } from "../../model/model-step-port.js";
import type { WorkerControlDecision, WorkerInvokeCapabilityDecision } from "./contracts.js";
import type { buildWorkerDecisionInput } from "./input.js";

// The exact accepted decision travels directly to execution. The binding cannot
// be serialized, copied into a later decision, or restored by replaying controls.
const deliveries = new WeakMap<WorkerInvokeCapabilityDecision, ToolControlsReference>();

export async function prepareWorkerControlsReference(
  provider: Partial<ToolAvailabilitySource>,
  input: ReturnType<typeof buildWorkerDecisionInput>,
  controller: ModelStepContextCompactionController,
) {
  const pending = input.pendingCapabilitySelection;
  if (!pending?.selectionControls || controller.optionalReference || !provider.getControlsReference) return;
  const after = input.context.messages.at(-1);
  if (after?.role !== "user") return;
  const reference = await provider.getControlsReference(pending.capabilityId, pending.selectionControls);
  if (!reference) return;
  let delivered = false;
  const optionalReference = {
    after,
    message: { role: "user" as const, content: JSON.stringify(reference.data) },
    nextStepReserveTokens: 0,
    // Budget retries can omit a reference that fit on an earlier attempt.
    onDelivery(included: boolean) { delivered = included; },
  };
  return {
    controller: { ...controller, optionalReference },
    bind(decision: WorkerControlDecision) {
      if (!delivered || decision.action !== "invoke_capability" || !("controls" in decision)) return;
      if (decision.capabilityId === pending.capabilityId) deliveries.set(decision, reference);
    },
  };
}

export async function executeWithControlsReference<T>(
  decision: WorkerInvokeCapabilityDecision, execute: () => Promise<T>,
): Promise<T> {
  const reference = deliveries.get(decision);
  if (!reference) return execute();
  deliveries.delete(decision);
  reference.onDelivery(true);
  try {
    return await execute();
  } finally {
    // Includes intervention before dispatch, cancellation, approval waits and failed input parsing.
    reference.onDelivery(false);
  }
}
