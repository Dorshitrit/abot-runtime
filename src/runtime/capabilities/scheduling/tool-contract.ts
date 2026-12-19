import type {
  ToolNormalInvocationContract,
  ToolNormalInvocationOperation,
  ToolNormalInvocationPropertyInput,
} from "../../../capabilities/tool-types.js";
import { scheduleCreateOperations } from "./create-operations.js";
import { scheduleUpdateOperations } from "./update-operations.js";
import { scheduleJobId, scheduleTextField as text } from "./tool-input-properties.js";
import { modelReasoningControlProperties } from "../model-reasoning-controls.js";
import { projectToolNormalInvocationInput } from "../../../capabilities/normal-invocation/input-property-modes.js";
const identity = { jobId: scheduleJobId };

/** Offer tuning only as an explicit action, keeping approved calls restorable. */
export function schedulingModelInput(operation: ToolNormalInvocationOperation) {
  const action = operation.fixedParams?.action;
  if (action !== "create" && action !== "update") return operation.input;
  const fields = Object.keys(operation.input.properties)
    .filter(name => !Object.hasOwn(modelReasoningControlProperties, name));
  return projectToolNormalInvocationInput(operation.input, fields);
}

function operation(
  operationId: string,
  summary: string,
  properties: Record<string, ToolNormalInvocationPropertyInput>,
  required: string[],
  effect: "read_only" | "mutating",
): ToolNormalInvocationOperation {
  return {
    operationId,
    summary,
    effect,
    approval: "request_policy",
    fixedParams: { action: operationId },
    input: {
      type: "object",
      additionalProperties: false,
      properties,
      required,
    },
  };
}

export const schedulingToolContract: ToolNormalInvocationContract = {
  version: 1,
  operations: [
    ...scheduleCreateOperations,
    operation(
      "list",
      "List schedules across chats with exact IDs. Recheck after access changes. If the target is unclear, ask even when only one job is visible. Times use each schedule's time zone. Up to 100 jobs, newest first, no prompts. Pass nextCursor as cursor until null. Restart on stale cursor.",
      {
        cursor: text(200),
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      [],
      "read_only",
    ),
    operation(
      "get",
      "Read a schedule and its accessible recent runs by exact Job ID.",
      identity,
      ["jobId"],
      "read_only",
    ),
    ...scheduleUpdateOperations,
    operation(
      "set_schedule_reasoning",
      "Only for an explicit change to a schedule's reasoning settings. Check its supportsReasoningBudget first. Supply reasoningBudgetTokens only for budget mode. Use inherit to reset to profile defaults.",
      { ...identity, ...modelReasoningControlProperties },
      ["jobId", "reasoningMode"],
      "mutating",
    ),
    operation(
      "pause",
      "Pause future starts of this Job, including its pending occurrence. An already-started run continues.",
      identity,
      ["jobId"],
      "mutating",
    ),
    operation(
      "resume",
      "Resume this paused Job from its next future occurrence, without backfill.",
      identity,
      ["jobId"],
      "mutating",
    ),
    operation(
      "cancel",
      "Cancel this Job and its pending occurrence. An already-started run continues. If the target is unclear or creation was unconfirmed, ask before cancelling. Never substitute another job.",
      identity,
      ["jobId"],
      "mutating",
    ),
    operation(
      "run_now",
      "Request one immediate run in the schedule's original chat. If that chat is busy the run waits. Its recurrence stays unchanged.",
      identity,
      ["jobId"],
      "mutating",
    ),
  ],
};

export const scheduleTargetOperations = schedulingToolContract.operations.filter(
  operation => operation.input.required.includes("jobId"),
);
