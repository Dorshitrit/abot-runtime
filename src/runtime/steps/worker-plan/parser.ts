import type { StructuredModelValidationIssue } from "../../model/invoke-structured-step.js";
import {
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH,
  composeRoleCallPlanChildObjective,
  type RoleCallPlanProposedItems,
} from "../../orchestration/role-calls/index.js";
import {
  parseWorkerCapabilityScopeDecision,
  type WorkerCapabilityScopeDecisionContract,
} from "../worker-capability-scope-decision.js";
import type { WorkerPlanInvocation } from "./contracts.js";

export function parseWorkerPlanDeclaration(
  record: Record<string, unknown>,
  maxItems: number,
  issues: StructuredModelValidationIssue[],
  itemScopes: WorkerCapabilityScopeDecisionContract,
): WorkerPlanInvocation | undefined {
  if (maxItems < 1) {
    issues.push(workerPlanIssue("planner_plan_unavailable", "decision.action"));
    return undefined;
  }
  const plan = asRecord(record.plan);
  if (!plan) {
    issues.push(workerPlanIssue("planner_plan_invalid", "decision.plan"));
    return undefined;
  }
  exactKeys(plan, ["summary", "items"], issues, "decision.plan");
  validateBoundedText(
    plan.summary,
    ROLE_CALL_OBJECTIVE_MAX_LENGTH,
    "planner_plan_summary_invalid",
    "decision.plan.summary",
    issues,
  );
  const items = parseItems(plan.items, maxItems, "decision.plan.items", issues, itemScopes);
  const first = items?.[0];
  const objective = first && composeRoleCallPlanChildObjective([first], ROLE_CALL_OBJECTIVE_MAX_LENGTH);
  if (!objective) {
    issues.push(workerPlanIssue("planner_plan_item_unavailable", "decision.plan.items"));
    return undefined;
  }
  if (issues.length > 0 || !items || typeof plan.summary !== "string") return undefined;
  return {
    objective,
    ...(first.workerCapabilityScope ? { workerCapabilityScope: first.workerCapabilityScope } : {}),
    plannerPlan: Object.freeze({
      mode: "declare",
      plan: Object.freeze({ summary: plan.summary.trim(), items }),
      selectedItemIndexes: Object.freeze([0]),
    }),
  };
}

function parseItems(
  value: unknown,
  maxItems: number,
  pathPrefix: string,
  issues: StructuredModelValidationIssue[],
  itemScopes: WorkerCapabilityScopeDecisionContract,
): RoleCallPlanProposedItems | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxItems) {
    issues.push(workerPlanIssue("planner_plan_items_invalid", pathPrefix));
    return undefined;
  }
  const items: RoleCallPlanProposedItems[number][] = [];
  for (const [index, valueItem] of value.entries()) {
    const item = asRecord(valueItem);
    const path = `${pathPrefix}.${index}`;
    if (!item) {
      issues.push(workerPlanIssue("planner_plan_item_invalid", path));
      continue;
    }
    const fields = itemScopes.required
      ? ["title", "objective", "workerCapabilityScope"]
      : ["title", "objective"];
    exactKeys(item, fields, issues, path);
    const scope = parseWorkerCapabilityScopeDecision(item.workerCapabilityScope, itemScopes);
    if (itemScopes.required && !scope) {
      issues.push(
        workerPlanIssue(
          "planner_worker_capability_scope_invalid",
          `${path}.workerCapabilityScope.catalogGroupIds`,
        ),
      );
    }
    validateBoundedText(
      item.title,
      ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH,
      "planner_plan_item_title_invalid",
      `${path}.title`,
      issues,
    );
    validateBoundedText(
      item.objective,
      ROLE_CALL_OBJECTIVE_MAX_LENGTH,
      "planner_objective_invalid",
      `${path}.objective`,
      issues,
    );
    if (
      typeof item.title === "string" &&
      item.title.trim().length > 0 &&
      item.title.length <= ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH &&
      typeof item.objective === "string" &&
      item.objective.trim().length > 0 &&
      item.objective.length <= ROLE_CALL_OBJECTIVE_MAX_LENGTH
    ) {
      items.push({
        title: item.title.trim(),
        objective: item.objective.trim(),
        workerCapabilityScope: scope ?? null,
      });
    }
  }
  return items.length === value.length
    ? Object.freeze(items.map((item) => Object.freeze(item)))
    : undefined;
}

function exactKeys(
  record: Record<string, unknown>,
  expectedKeys: readonly string[],
  issues: StructuredModelValidationIssue[],
  path: string,
): void {
  const expected = new Set(expectedKeys);
  const actual = Object.keys(record);
  if (
    actual.length !== expected.size ||
    actual.some((key) => !expected.has(key))
  ) {
    issues.push(workerPlanIssue("planner_decision_shape_invalid", path));
  }
}

function validateBoundedText(
  value: unknown,
  maximumLength: number,
  code: string,
  path: string,
  issues: StructuredModelValidationIssue[],
): void {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (
    typeof value !== "string" ||
    normalized.length === 0 ||
    value.length > maximumLength
  ) {
    issues.push(workerPlanIssue(code, path));
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Preserve the plan validation codes and repair text used by the Supervisor.
function workerPlanIssue(
  code: string,
  path: string,
): StructuredModelValidationIssue {
  return {
    code,
    path,
    message: `Planner decision failed ${code}.`,
  };
}
