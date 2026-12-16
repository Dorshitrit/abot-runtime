import type { WorkerControlDecision } from "./contracts.js";
import { readWorkerDecisionAction } from "./parser/action-validation.js";
import { readWorkerDecisionRecord } from "./parser/decision-shape-validation.js";

/** Only the fused Worker decision uses task progress as its action vocabulary. */
export const FUSED_ACTION = {
  return_result: "task_completed",
  return_failure: "blocked",
  invoke_capability: "continue",
  invoke_capabilities: "continue",
} as const satisfies Record<WorkerControlDecision["action"], string>;

type SelectionSchema = Record<string, unknown> & {
  anyOf?: readonly SelectionSchema[];
  properties?: Record<string, Record<string, unknown>>;
};

/** Project only the action discriminator. Capability IDs, controls and data are opaque. */
export function projectFusedSelectionSchema(selection: SelectionSchema): SelectionSchema {
  if (selection.anyOf) return { ...selection, anyOf: selection.anyOf.map(projectFusedSelectionSchema) };
  const field = selection.properties?.action;
  const values = field?.enum;
  const action = Array.isArray(values) && values.length === 1 ? readWorkerDecisionAction(values[0]) : undefined;
  if (!action) throw new Error("worker_fused_selection_action_missing");
  return {
    ...selection,
    properties: { ...selection.properties, action: { ...field, enum: [FUSED_ACTION[action]] } },
  };
}

/** Keep every field for the standard strict validator, including unexpected ones. */
export function readFusedSelection(value: unknown): Record<string, unknown> | undefined {
  const selection = readWorkerDecisionRecord(value);
  if (!selection) return undefined;
  switch (selection.action) {
    case FUSED_ACTION.return_result:
      return { ...selection, action: "return_result" };
    case FUSED_ACTION.return_failure:
      return { ...selection, action: "return_failure" };
    case FUSED_ACTION.invoke_capability:
      return { ...selection, action: Object.hasOwn(selection, "invocations") ? "invoke_capabilities" : "invoke_capability" };
    default:
      return undefined;
  }
}
