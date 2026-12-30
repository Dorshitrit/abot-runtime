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
export function projectFusedSelectionSchema(selection: SelectionSchema, offerToolChange = false): SelectionSchema {
  if (selection.anyOf) return {
    ...selection, anyOf: selection.anyOf.map(item => projectFusedSelectionSchema(item, offerToolChange)),
  };
  const field = selection.properties?.action;
  const values = field?.enum;
  if (Array.isArray(values) && values.length === 1 && values[0] === "repair_capability") return selection;
  const action = Array.isArray(values) && values.length === 1 ? readWorkerDecisionAction(values[0]) : undefined;
  if (!action) throw new Error("worker_fused_selection_action_missing");
  const actions = [FUSED_ACTION[action], ...(offerToolChange && action === "return_failure" ? ["change_tools"] : [])];
  return {
    ...selection,
    properties: { ...selection.properties, action: { ...field, enum: actions } },
  };
}

/** Keep every field for the standard strict validator, including unexpected ones. */
export function readFusedSelection(value: unknown, offerToolChange = false): Readonly<{
  choice: Record<string, unknown>;
  toolChangeRequested?: true;
}> | undefined {
  const selection = readWorkerDecisionRecord(value);
  if (!selection) return undefined;
  switch (selection.action) {
    case "repair_capability":
      return { choice: selection };
    case FUSED_ACTION.return_result:
      return { choice: { ...selection, action: "return_result" } };
    case "change_tools":
      if (!offerToolChange) return undefined;
      return { choice: { ...selection, action: "return_failure" }, toolChangeRequested: true };
    case FUSED_ACTION.return_failure:
      return { choice: { ...selection, action: "return_failure" } };
    case FUSED_ACTION.invoke_capability:
      return { choice: { ...selection, action: Object.hasOwn(selection, "invocations") ? "invoke_capabilities" : "invoke_capability" } };
    default:
      return undefined;
  }
}
