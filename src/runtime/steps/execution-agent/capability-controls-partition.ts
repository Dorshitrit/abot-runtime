import {
  EMPTY_CAPABILITY_CONTROLS_SCHEMA,
  partitionCapabilityControlsSchema,
  type CapabilityControl,
  type CapabilityControlsPartitionResult,
  type CapabilityDescriptor,
} from "../../orchestration/capability-adapters/index.js";
import { EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH } from "./capability-invocation-contract.js";

/** Keep free text that can outgrow the decision's objective in the controls step. */
function needsSeparateTextAuthoring(control: CapabilityControl): boolean {
  const value = control.type === "array" ? control.items : control;
  if (value.type !== "string" || "enum" in value) return false;
  return !("maxLength" in value) || value.maxLength > EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH;
}

/** Preserve explicit selection bindings and complete source-bound payload inputs. */
export function ownsExecutionDecisionControls(descriptor: CapabilityDescriptor): boolean {
  if (descriptor.preparedPayloadSource) return true;
  if (descriptor.requiresPayloadAuthoringObjective) return false;
  const selected = descriptor.selectionControlIds ?? [];
  if (selected.length && descriptor.controls.required.some(id => !selected.includes(id))) return false;
  return Object.entries(descriptor.controls.properties).every(
    ([id, control]) => selected.includes(id) || !needsSeparateTextAuthoring(control),
  );
}

/**
 * This is an EA model-facing projection, not a change to the shared descriptor.
 * Optional controls remain optional: a generated null is an intentional omission,
 * normalized by the decision parser before execution, never a later choice.
 */
export function partitionExecutionCapabilityControls(
  descriptor: CapabilityDescriptor,
): CapabilityControlsPartitionResult {
  const partition = partitionCapabilityControlsSchema(
    descriptor.controls,
    descriptor.selectionControlIds,
  );
  if (!partition.ok) return partition;
  if (!ownsExecutionDecisionControls(descriptor)) return partition;
  const fullSchema = partition.value.fullSchema;
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({
      fullSchema,
      selectionSchema: fullSchema,
      remainingSchema: EMPTY_CAPABILITY_CONTROLS_SCHEMA,
      selectionControlIds: Object.freeze(Object.keys(fullSchema.properties)),
    }),
  });
}
