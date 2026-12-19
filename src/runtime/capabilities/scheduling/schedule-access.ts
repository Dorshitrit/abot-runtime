import type { ToolPermissionMode } from "../../../capabilities/tool-permission-mode.js";
import type { SchedulerJob, SchedulerRun } from "../../scheduler/contracts.js";
import { isSchedulerToolPermissionMode, requireSchedulerToolPermissionMode } from "../../scheduler/tool-permission-mode.js";
import { SchedulerValidationError } from "../../scheduler/validation-error.js";

export type ScheduleCaller = Readonly<{
  sessionId: string;
  environmentId: string;
  mode: ToolPermissionMode;
}>;

const permissionRank: Record<ToolPermissionMode, number> = {
  ask: 0,
  full_access: 1,
  full_plus: 2,
};

export function scheduleCaller(
  sessionId: string,
  environmentId: string,
  mode?: ToolPermissionMode,
): ScheduleCaller {
  if (!isSchedulerToolPermissionMode(mode))
    throw new Error("schedule_execution_authority_required");
  return { sessionId, environmentId, mode };
}

/** A run retains its own access even if the Job's access later changes. Legacy runs used Full. */
export function canAccessSchedule(caller: ScheduleCaller, target: SchedulerJob | SchedulerRun): boolean {
  if (target.environmentId !== caller.environmentId) return false;
  const saved = "jobId" in target
    ? requireSchedulerToolPermissionMode(target.toolPermissionMode)
    : target.toolPermissionMode;
  if (!isSchedulerToolPermissionMode(saved)) return false;
  return permissionRank[caller.mode] >= permissionRank[saved];
}

/** Missing and inaccessible IDs must be indistinguishable, including in the original chat. */
export class ScheduleUnavailableError extends SchedulerValidationError {
  constructor() {
    super("schedule_job_not_found", "The schedule may be missing or require higher tool access, even in this chat.");
  }
}

export function requireAccessibleSchedule(caller: ScheduleCaller, job: SchedulerJob | null): SchedulerJob {
  if (!job || !canAccessSchedule(caller, job)) throw new ScheduleUnavailableError();
  return job;
}
