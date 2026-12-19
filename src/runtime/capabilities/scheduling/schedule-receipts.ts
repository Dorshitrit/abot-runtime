import type { RuntimeConfig } from "../../ports.js";
import type { SchedulerJob, SchedulerRun } from "../../scheduler/contracts.js";
import { localSchedule, scheduleLocalInstant } from "./local-time.js";
import { supportsScheduleReasoning } from "./model-validation.js";
import { canAccessSchedule, type ScheduleCaller } from "./schedule-access.js";

/** A job is managed by its own ID. Chat identifiers stay with the scheduler. */
export function scheduleSummary(job: SchedulerJob, config: RuntimeConfig) {
  return {
    id: job.id,
    title: job.title,
    modelProfileId: job.modelProfileId,
    agentMode: job.agentMode,
    toolPermissionMode: job.toolPermissionMode,
    supportsReasoningBudget: supportsScheduleReasoning(config, job.modelProfileId),
    reasoningPreference: job.reasoningPreference,
    timeZone: job.timeZone,
    schedule: localSchedule(job.schedule, job.timeZone),
    nextRunAt: job.nextRunAt ? scheduleLocalInstant(job.nextRunAt, job.timeZone) : null,
    state: job.state,
    revision: job.revision,
  };
}

export function scheduleMutationReceipt(job: SchedulerJob, config: RuntimeConfig) {
  return {
    value: scheduleSummary(job, config),
    // Preserve the UTC instant expected by existing timeline and replay consumers.
    eventMeta: job.nextRunAt ? { scheduleNextRunAt: job.nextRunAt } : undefined,
  };
}

export function scheduleRunStatus(run: SchedulerRun) {
  return {
    id: run.id,
    jobId: run.jobId,
    jobRevision: run.jobRevision,
    status: run.status,
    trigger: run.trigger,
    timeZone: run.timeZone,
    toolPermissionMode: run.toolPermissionMode,
    scheduledAt: scheduleLocalInstant(run.scheduledAt, run.timeZone),
    startedAt: run.startedAt && scheduleLocalInstant(run.startedAt, run.timeZone),
    finishedAt: run.finishedAt && scheduleLocalInstant(run.finishedAt, run.timeZone),
  };
}

export function scheduleDetails(
  job: SchedulerJob,
  recent: readonly SchedulerRun[],
  caller: ScheduleCaller,
  config: RuntimeConfig,
) {
  const runs = recent.filter(run => canAccessSchedule(caller, run)).reverse().map(run => {
    const status = scheduleRunStatus(run);
    if (run.sessionId !== caller.sessionId) return status;
    return { ...status, prompt: run.prompt, resultText: run.resultText, error: run.error };
  });
  return { job: { ...scheduleSummary(job, config), prompt: job.prompt }, runs };
}
