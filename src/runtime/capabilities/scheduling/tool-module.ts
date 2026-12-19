import { readCreatedModelReasoningControls, readUpdatedModelReasoningControls } from "../model-reasoning-controls.js";
import { CORE_TOOL_CONTRACTS } from "../core-tool-contracts.js";
import type {
  ToolExecutionContext,
  ToolModuleDeclaration,
} from "../../../capabilities/tool-types.js";
import type { RuntimeConfig } from "../../ports.js";
import type {
  SchedulerScheduleInput,
  SchedulerService,
  UpdateSchedulerJobInput,
} from "../../scheduler/contracts.js";
import { resolveModelSelection } from "../../model/model-selection.js";
import { requireCreateCalendarTimeZone } from "./create-time-zone.js";
import { requireAvailableScheduleModel, scheduleReasoningPatch } from "./model-validation.js";
import { createSchedulerJobPage } from "./job-list-page.js";
import { scheduleCaller, ScheduleUnavailableError } from "./schedule-access.js";
import { scheduleDetails, scheduleMutationReceipt, scheduleRunStatus } from "./schedule-receipts.js";
import { SCHEDULING_TOOL_EVENT_PRESENTATION } from "./event-presentation.js";
import { requireScheduleText as requireText } from "./tool-input-properties.js";
import {
  createSchedulingExecutionAdapter,
  requireScheduleBinding,
  resolveScheduleTarget,
} from "./execution-binding.js";

function scheduleInput(
  params: Record<string, unknown>,
): SchedulerScheduleInput {
  const kind = params.scheduleKind;
  if (kind === "timer") return { kind, delayMs: Number(params.delayMs) };
  if (kind === "once")
    return { kind, at: requireText(params.at, "exact_time") };
  if (kind === "interval")
    return {
      kind,
      everyMs: Number(params.everyMs),
      ...(params.anchorAt
        ? { anchorAt: requireText(params.anchorAt, "anchor_time") }
        : {}),
    };
  if (kind === "daily")
    return { kind, at: requireText(params.at, "exact_time") };
  if (kind === "weekly")
    return {
      kind,
      at: requireText(params.at, "exact_time"),
      weekdays: Array.isArray(params.weekdays)
        ? params.weekdays.map(Number)
        : [],
    };
  if (kind === "monthly")
    return {
      kind,
      at: requireText(params.at, "exact_time"),
      dayOfMonth: Number(params.dayOfMonth),
    };
  throw new Error("schedule_kind_required");
}

function updateInput(
  params: Record<string, unknown>,
  config: RuntimeConfig,
  modelProfileId: string,
): UpdateSchedulerJobInput {
  if (params.modelProfileId !== undefined) {
    requireAvailableScheduleModel(config, params.modelProfileId);
  }
  return {
    ...readUpdatedModelReasoningControls(params, modelProfileId, params.modelProfileId ?? modelProfileId),
    ...(params.title !== undefined
      ? { title: requireText(params.title, "title") }
      : {}),
    ...(params.prompt !== undefined
      ? { prompt: requireText(params.prompt, "prompt") }
      : {}),
    ...(params.modelProfileId !== undefined
      ? { modelProfileId: requireText(params.modelProfileId, "model") }
      : {}),
    ...(params.agentMode !== undefined
      ? { agentMode: params.agentMode as "fast" | "reasoning" | "deep" }
      : {}),
    ...(params.timeZone !== undefined
      ? { timeZone: requireText(params.timeZone, "time_zone") }
      : {}),
    ...(params.scheduleKind !== undefined
      ? { schedule: scheduleInput(params) }
      : {}),
  };
}

export function createSchedulingToolModule(
  service: SchedulerService,
  config: RuntimeConfig,
  ready: () => Promise<void>,
): ToolModuleDeclaration {
  async function execute(
    params: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<{ value: unknown; eventMeta?: Record<string, unknown> }> {
    await ready();
    context?.abortSignal?.throwIfAborted();
    const sessionId = requireText(
      context?.sharedState?.currentSessionId,
      "session",
    );
    const action = requireText(params.action, "action");
    const authority = context?.executionAuthority;
    const caller = scheduleCaller(sessionId, config.runtimeId, authority?.toolPermissionMode);
    if (action === "list" || action === "create")
      requireScheduleBinding(caller, action, authority);
    if (action === "list")
      return { value: createSchedulerJobPage(await service.list(), params, caller, config) };
    if (action === "create") {
      requireCreateCalendarTimeZone(params);
      const request = context?.sharedState?.requestContext;
      const selection = resolveModelSelection({
        agentMode: request?.agentMode,
        modelPreference: request?.modelPreference,
        modelPolicy: config.models,
      });
      const created = await service.create({
        sessionId,
        toolPermissionMode: caller.mode,
        title: requireText(params.title, "title"),
        prompt: requireText(params.prompt, "prompt"),
        modelProfileId: requireText(
          selection.execution.primaryProfileId,
          "model",
        ),
        agentMode: selection.agentMode,
        ...readCreatedModelReasoningControls(params, selection.execution.primaryProfileId),
        timeZone: params.timeZone
          ? requireText(params.timeZone, "time_zone")
          : Intl.DateTimeFormat().resolvedOptions().timeZone,
        schedule: scheduleInput(params),
      });
      return scheduleMutationReceipt(created, config);
    }
    const job = await resolveScheduleTarget(service, caller, action, params.jobId);
    context?.abortSignal?.throwIfAborted();
    requireScheduleBinding(caller, action, authority, job);
    const { id } = job;
    if (action === "get") {
      const recent = await service.listRuns(id, { limit: 20 });
      return { value: scheduleDetails(job, recent, caller, config) };
    }
    const guard = { sessionId: job.sessionId, expectedRevision: job.revision };
    if (action === "update" || action === "set_schedule_reasoning") {
      const patch = action === "update"
        ? updateInput(params, config, job.modelProfileId)
        : scheduleReasoningPatch(config, job.modelProfileId, params);
      return scheduleMutationReceipt(await service.update(id, patch, guard), config);
    }
    if (action === "pause" || action === "resume" || action === "cancel")
      return scheduleMutationReceipt(await service[action](id, guard), config);
    if (action === "run_now") return { value: scheduleRunStatus(await service.runNow(id, guard)) };
    throw new Error("schedule_action_unknown");
  }

  return {
    definition: {
      name: CORE_TOOL_CONTRACTS.scheduling.name,
      searchKeywords: ["reminders", "alarms", "scheduled tasks"],
      description:
        "Create schedules with this request's model and tool access. Manage schedules across chats at equal or lower tool access. Each schedule runs in its original chat.",
      routingCapability: "semantic_mutation",
      catalogGroups: ["scheduling"],
      developmentRoles: ["auxiliary"],
      controlsRefinement: "mechanical_when_complete",
      eventPresentation: SCHEDULING_TOOL_EVENT_PRESENTATION,
    },
    normalInvocation: CORE_TOOL_CONTRACTS.scheduling.normalInvocation,
    adapter: createSchedulingExecutionAdapter(service, ready, config.runtimeId),
    async implementation(params, context) {
      try {
        const result = await execute(params, context);
        const isScheduleMutation =
          params.action !== "list" && params.action !== "get";
        return {
          ok: true,
          content: JSON.stringify(result.value),
          producedNewInformation: true,
          data: {
            ...(result.eventMeta ? { eventMeta: result.eventMeta } : {}),
            mutationEvidence: isScheduleMutation,
            currentStateEvidence: true,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          content: message,
          error: error instanceof ScheduleUnavailableError ? error.code : message,
          producedNewInformation: false,
        };
      }
    },
  };
}
