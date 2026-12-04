import type { ChatMessage } from "../../../../model-gateway/types.js";
import type { ModelStepContextCompactionController } from "../../../model/model-step-port.js";

type PendingSlot = Readonly<{
  capabilityId: string;
  slot?: string;
  remainingControls?: object;
  controlsReference?: object;
}>;

/** Share identical documentation only inside the current, runtime-authored controls assignment. */
export function createBatchControlsReferenceProjection(
  messages: readonly ChatMessage[], assignment: string,
): ModelStepContextCompactionController["projectForCompaction"] {
  const matches = messages.filter(message => message.role === "user" && message.content === assignment);
  if (matches.length !== 1) return undefined;
  const original = matches[0]!;
  return (current) => {
    const index = current.indexOf(original);
    if (index < 0 || original.content !== assignment || current.lastIndexOf(original) !== index) return current;
    const record = JSON.parse(assignment) as { kind: string; pendingCapabilityBatchSelection: readonly PendingSlot[] };
    const slots = record.pendingCapabilityBatchSelection;
    if (record.kind !== "runtime_worker_capability_execution_assignment" || !Array.isArray(slots)) return current;
    const firstSlots = new Map<string, string>();
    let shared = false;
    const pendingCapabilityBatchSelection = slots.map((entry, index) => {
      const { remainingControls, controlsReference, ...selection } = entry;
      if (!remainingControls || !controlsReference || entry.slot !== `invocation_${index + 1}`) return entry;
      const key = JSON.stringify([entry.capabilityId, remainingControls, controlsReference]);
      const slot = firstSlots.get(key);
      if (!slot) {
        firstSlots.set(key, entry.slot);
        return entry;
      }
      shared = true;
      return { ...selection, controlsInputFrom: { slot, fields: ["remainingControls", "controlsReference"] } };
    });
    if (!shared) return current;
    const content = JSON.stringify({ ...record, pendingCapabilityBatchSelection });
    if (content.length >= assignment.length) return current;
    return current.map(message => message === original && message.role === "user" ? { ...message, content } : message);
  };
}
