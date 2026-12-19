import type { SchedulerJob } from "../../scheduler/contracts.js";
import { canAccessSchedule, type ScheduleCaller } from "./schedule-access.js";
import { scheduleSummary } from "./schedule-receipts.js";
import type { RuntimeConfig } from "../../ports.js";

/** Filter before pagination so cursors and omitted counts cannot reveal hidden Jobs. */
export function createSchedulerJobPage(
  jobs: readonly SchedulerJob[],
  params: { cursor?: unknown; limit?: unknown },
  caller: ScheduleCaller,
  config: RuntimeConfig,
) {
  const limit = params.limit === undefined ? 100 : params.limit;
  if (!isSupportedPageLimit(limit))
    throw new Error("schedule_page_limit_invalid");
  const ordered = jobs.filter(job => canAccessSchedule(caller, job)).sort(compareNewestJobs);
  const offset = cursorOffset(ordered, params.cursor);
  const page = ordered.slice(offset, offset + limit);
  const omittedCount = Math.max(0, ordered.length - offset - page.length);
  return {
    ...describeListAccess(caller.mode),
    jobs: page.map(job => scheduleSummary(job, config)),
    omittedCount,
    nextCursor: omittedCount > 0 ? page.at(-1)!.id : null,
  };
}

/** State the caller's view, never whether anything was filtered out. */
function describeListAccess(mode: ScheduleCaller["mode"]) {
  if (mode === "full_plus") return {};
  const level = mode === "ask" ? "Ask" : "Full";
  return {
    accessScope: "Omit access caveats in routine lists. Explain this limit only if asked about access or " +
      "a specific expected schedule is missing after checking all pages. " +
      `At ${level} access, the list excludes higher-access schedules even in this chat. ` +
      "Absence does not establish deletion or a hidden match.",
  };
}

function isSupportedPageLimit(value: unknown): value is number {
  if (!Number.isSafeInteger(value)) return false;
  if (Number(value) < 1) return false;
  return Number(value) <= 100;
}

function cursorOffset(jobs: readonly SchedulerJob[], cursor: unknown): number {
  if (cursor === undefined) return 0;
  if (typeof cursor !== "string") throw new Error("schedule_cursor_invalid");
  if (!cursor) throw new Error("schedule_cursor_invalid");
  const index = jobs.findIndex((job) => job.id === cursor);
  if (index < 0) throw new Error("schedule_cursor_not_found");
  return index + 1;
}

function compareNewestJobs(left: SchedulerJob, right: SchedulerJob): number {
  const created = right.createdAt.localeCompare(left.createdAt);
  if (created !== 0) return created;
  return right.id.localeCompare(left.id);
}
