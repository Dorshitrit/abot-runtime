import {
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH,
} from "../../orchestration/role-calls/index.js";

export function orderedWorkerPlanSchema(
  maxItems: number,
  scopeSchema?: Record<string, unknown>,
) {
  return exactObject({
    summary: boundedText(ROLE_CALL_OBJECTIVE_MAX_LENGTH),
    items: planItemsSchema(maxItems, scopeSchema),
  });
}

function planItemsSchema(
  maxItems: number,
  scopeSchema?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "array",
    minItems: 1,
    maxItems,
    items: exactObject({
      title: boundedText(ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH),
      objective: boundedText(ROLE_CALL_OBJECTIVE_MAX_LENGTH),
      ...(scopeSchema ? { workerCapabilityScope: scopeSchema } : {}),
    }),
  };
}

function exactObject(
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function boundedText(maxLength: number): Record<string, unknown> {
  return {
    type: "string",
    minLength: 1,
    maxLength,
  };
}
