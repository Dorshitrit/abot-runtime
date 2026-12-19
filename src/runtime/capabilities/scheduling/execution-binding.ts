import { createHash } from "node:crypto";
import type { ToolCallAdapter, ToolExecutionAuthority } from "../../../capabilities/tool-types.js";
import type { SchedulerJob, SchedulerService } from "../../scheduler/contracts.js";
import { requireAccessibleSchedule, scheduleCaller, type ScheduleCaller } from "./schedule-access.js";
import { scheduleTargetOperations } from "./tool-contract.js";
import { requireScheduleText } from "./tool-input-properties.js";

const targetActions = new Set(scheduleTargetOperations.map(operation => operation.fixedParams?.action));

/** Preserve the field order and numeric revision used to bind pending approvals. */
function scheduleTargetIdentityParts(caller: ScheduleCaller, action: string, job: SchedulerJob) {
  const parts = [job.sessionId, job.id, job.revision, action, job.toolPermissionMode, caller.mode];
  if (caller.sessionId !== job.sessionId) parts.push(caller.environmentId, caller.sessionId);
  return parts;
}

function scheduleExecutionIdentity(caller: ScheduleCaller, action: string, job?: SchedulerJob): string {
  const parts = job
    ? scheduleTargetIdentityParts(caller, action, job)
    : [caller.sessionId, action, caller.environmentId, caller.mode];
  return createHash("sha256").update(JSON.stringify(["schedules", ...parts])).digest("hex");
}

/** Recheck the exact target at execution. An approval cannot replace the caller's permission level. */
export function requireScheduleBinding(
  caller: ScheduleCaller,
  action: string,
  authority: ToolExecutionAuthority | undefined,
  job?: SchedulerJob,
): void {
  if (!authority?.executionIdentity) throw new Error("schedule_execution_authority_required");
  if (authority.executionIdentity !== scheduleExecutionIdentity(caller, action, job))
    throw new Error("schedule_execution_identity_mismatch");
}

export async function resolveScheduleTarget(
  service: SchedulerService,
  caller: ScheduleCaller,
  action: string,
  jobId: unknown,
): Promise<SchedulerJob> {
  if (!targetActions.has(action)) throw new Error("schedule_action_unknown");
  const id = requireScheduleText(jobId, "job_id");
  return requireAccessibleSchedule(caller, await service.get(id));
}

export function createSchedulingExecutionAdapter(
  service: SchedulerService,
  ready: () => Promise<void>,
  environmentId: string,
): ToolCallAdapter {
  return {
    async executionBinding(call, context) {
      context.abortSignal?.throwIfAborted();
      const sessionId = requireScheduleText(context.sessionId, "session");
      const caller = scheduleCaller(sessionId, environmentId, context.toolPermissionMode);
      const action = requireScheduleText(call.params.action, "action");
      if (action === "list" || action === "create")
        return { identity: scheduleExecutionIdentity(caller, action) };
      await ready();
      context.abortSignal?.throwIfAborted();
      const job = await resolveScheduleTarget(service, caller, action, call.params.jobId);
      context.abortSignal?.throwIfAborted();
      return {
        identity: scheduleExecutionIdentity(caller, action, job),
        metadata: {
          scheduleAction: action,
          scheduleJobId: job.id,
          scheduleTitle: job.title.slice(0, 200),
          ...(job.title.length > 200 ? { scheduleTitleTruncated: true } : {}),
          scheduleExpectedRevision: job.revision,
          scheduleToolPermissionMode: job.toolPermissionMode,
        },
      };
    },
  };
}
