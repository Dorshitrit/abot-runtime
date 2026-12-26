import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import {
  createStructuredDecisionEnvelopeSchema,
  structuredDecisionVariantSchemaPath,
} from "../../model/structured-decision-envelope.js";
import { ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH } from "../../orchestration/role-calls/index.js";
import {
  isRuntimeDelegateRoleId,
  type RuntimeDelegateRoleId,
} from "../../orchestration/roles.js";
import type { WorkerCapabilityCatalogGroup } from "../../orchestration/worker-capabilities/index.js";
import { createWorkerCapabilityScopeDecisionContract } from "../worker-capability-scope-decision.js";
import {
  isPlannerChildRoleId,
  PLANNER_CHILD_ROLE_IDS,
  PLANNER_DISPATCH_ITEM_COUNT,
  PLANNER_OBJECTIVE_MAX_LENGTH,
  type PlannerChildRoleId,
  type PlannerDecisionPlanContext,
} from "./contracts.js";
import {
  normalizePlannerDecisionPlanContext,
  isOrderedPlannerBatch,
  plannerPlanAllowsInvocation,
} from "./plan.js";

export function createPlannerDecisionFormat(
  options: Readonly<{
    availableChildRoleIds?: readonly RuntimeDelegateRoleId[];
    availableWorkerCapabilityCatalog?: readonly WorkerCapabilityCatalogGroup[];
    planContext?: PlannerDecisionPlanContext;
  }> = {},
): ModelGatewayJsonSchemaFormat {
  const availableChildRoleIds = normalizeAvailableChildRoleIds(
    options.availableChildRoleIds ?? PLANNER_CHILD_ROLE_IDS,
  );
  const availableWorkerCapabilityCatalog =
    options.availableWorkerCapabilityCatalog ?? [];
  const workerCapabilityScopeContract =
    createWorkerCapabilityScopeDecisionContract(
      availableWorkerCapabilityCatalog,
    );
  const planContext = options.planContext
    ? normalizePlannerDecisionPlanContext(options.planContext)
    : undefined;
  const workerAvailable = availableChildRoleIds.includes("worker");
  const canInvoke =
    workerAvailable && plannerPlanAllowsInvocation(planContext);
  const selectingPlan = planContext?.mode === "select";
  const variants = [
    ...(!selectingPlan
      ? [
          exactObject({
            action: literal("return_result"),
            result: { type: "string", minLength: 1 },
          }),
        ]
      : []),
    exactObject({
      action: literal("return_failure"),
      reason: { type: "string", minLength: 1 },
    }),
  ];
  if (canInvoke) {
    variants.push(invokeRoleSchema({
      availableChildRoleIds: ["worker"],
      workerCapabilityScopeSchema: workerCapabilityScopeContract.schema,
      planContext,
    }));
  }

  return {
    type: "json_schema",
    name: "planner_decision",
    strict: true,
    postValidatedSchemaConstraints: canInvoke
      ? invokeRoleMaxLengthConstraints(planContext, variants.length, variants.length - 1)
      : [],
    schema: createStructuredDecisionEnvelopeSchema(variants),
  };
}

function invokeRoleSchema(params: {
  availableChildRoleIds: readonly PlannerChildRoleId[];
  workerCapabilityScopeSchema?: Record<string, unknown>;
  planContext?: PlannerDecisionPlanContext;
}): Record<string, unknown> {
  const dispatchItemCount = resolveWorkerDispatchItemCount(
    params.availableChildRoleIds,
  );
  return exactObject({
    action: literal("invoke_role"),
    roleId: {
      type: "string",
      enum: [...params.availableChildRoleIds],
    },
    ...(params.workerCapabilityScopeSchema && !isOrderedPlannerBatch(params.planContext)
      ? {
          workerCapabilityScope: params.workerCapabilityScopeSchema,
        }
      : {}),
    ...planInvocationFields(params.planContext, dispatchItemCount, params.workerCapabilityScopeSchema),
  });
}

function resolveWorkerDispatchItemCount(
  availableChildRoleIds: readonly PlannerChildRoleId[],
): number | undefined {
  if (
    availableChildRoleIds.length === 1 &&
    availableChildRoleIds[0] === "worker"
  ) {
    return PLANNER_DISPATCH_ITEM_COUNT;
  }
  return undefined;
}

function planInvocationFields(
  planContext: PlannerDecisionPlanContext | undefined,
  dispatchItemCount: number | undefined,
  scopeSchema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!planContext) {
    return { objective: boundedText(PLANNER_OBJECTIVE_MAX_LENGTH) };
  }
  if (planContext.mode !== "select" && planContext.orderedDispatch) {
    const items = planItemsSchema(planContext.maxItems, scopeSchema);
    return planContext.mode === "extend"
      ? { extension: exactObject({ items }) }
      : { plan: exactObject({ summary: boundedText(PLANNER_OBJECTIVE_MAX_LENGTH), items }) };
  }
  switch (planContext.mode) {
    case "declare":
      return {
        plan: exactObject({
          summary: boundedText(PLANNER_OBJECTIVE_MAX_LENGTH),
          items: planItemsSchema(planContext.maxItems),
        }),
        selectedItemIndexes: selectedItemIndexesSchema(
          planContext.maxItems,
          dispatchItemCount,
        ),
      };
    case "extend":
      return {
        extension: exactObject({
          items: planItemsSchema(planContext.maxItems),
        }),
        selectedItemIndexes: selectedItemIndexesSchema(
          planContext.maxItems,
          dispatchItemCount,
        ),
      };
    case "select":
      return {
        planItemIds: {
          type: "array",
          minItems: dispatchItemCount ?? 1,
          maxItems: dispatchItemCount ?? planContext.pendingItems.length,
          items: {
            type: "string",
            enum: planContext.pendingItems.map((item) => item.itemId),
          },
        },
      };
  }
}

function planItemsSchema(maxItems: number, scopeSchema?: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "array",
    minItems: 1,
    maxItems,
    items: exactObject({
      title: boundedText(ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH),
      objective: boundedText(PLANNER_OBJECTIVE_MAX_LENGTH),
      ...(scopeSchema ? { workerCapabilityScope: scopeSchema } : {}),
    }),
  };
}

function selectedItemIndexesSchema(
  maxItems: number,
  dispatchItemCount: number | undefined,
): Record<string, unknown> {
  return {
    type: "array",
    minItems: dispatchItemCount ?? 1,
    maxItems: dispatchItemCount ?? maxItems,
    items: {
      type: "integer",
      minimum: 0,
      maximum: Math.max(0, maxItems - 1),
    },
  };
}

function invokeRoleMaxLengthConstraints(
  planContext: PlannerDecisionPlanContext | undefined,
  variantCount: number,
  variantIndex: number,
): Array<{ keyword: "maxLength"; path: string }> {
  const invokePath = structuredDecisionVariantSchemaPath(
    variantIndex,
    variantCount,
  );
  if (planContext?.mode === "select") {
    return [];
  }
  if (planContext?.mode === "extend") {
    return [
      {
        keyword: "maxLength",
        path: `${invokePath}/properties/extension/properties/items/items/properties/title/maxLength`,
      },
      {
        keyword: "maxLength",
        path: `${invokePath}/properties/extension/properties/items/items/properties/objective/maxLength`,
      },
    ];
  }
  if (planContext?.mode === "declare") {
    return [
      {
        keyword: "maxLength",
        path: `${invokePath}/properties/plan/properties/summary/maxLength`,
      },
      {
        keyword: "maxLength",
        path: `${invokePath}/properties/plan/properties/items/items/properties/title/maxLength`,
      },
      {
        keyword: "maxLength",
        path: `${invokePath}/properties/plan/properties/items/items/properties/objective/maxLength`,
      },
    ];
  }
  return [
    {
      keyword: "maxLength",
      path: `${invokePath}/properties/objective/maxLength`,
    },
  ];
}

export function normalizeAvailableChildRoleIds(
  values: readonly RuntimeDelegateRoleId[],
): readonly PlannerChildRoleId[] {
  if (!Array.isArray(values)) {
    throw new Error("planner_available_child_roles_invalid");
  }
  const unique = new Set<RuntimeDelegateRoleId>();
  const available: PlannerChildRoleId[] = [];
  for (const value of values) {
    if (!isRuntimeDelegateRoleId(value) || unique.has(value)) {
      throw new Error("planner_available_child_roles_invalid");
    }
    unique.add(value);
    if (isPlannerChildRoleId(value)) available.push(value);
  }
  return Object.freeze(available);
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

function literal(value: string): Record<string, unknown> {
  return { type: "string", enum: [value] };
}

function boundedText(maxLength: number): Record<string, unknown> {
  return {
    type: "string",
    minLength: 1,
    maxLength,
  };
}
