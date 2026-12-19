import type { SchedulerTimedSchedule } from "../../scheduler/contracts.js";

/** Use the offset at the scheduled instant, including overlap hours at DST changes. */
export function scheduleLocalInstant(instant: string, timeZone: string): string {
  if (!instant || timeZone === "UTC") return instant;
  const timestamp = Date.parse(instant);
  const parts = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(timestamp);
  const zone = parts.find(part => part.type === "timeZoneName")?.value;
  // ICU versions differ on whether a zero offset includes the numeric suffix.
  const offset = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zone === "GMT" ? "GMT+00:00" : zone ?? "");
  // Historical sub-minute offsets cannot be represented by this format.
  if (!offset) return instant;
  const minutes = (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === "-" ? -1 : 1);
  const local = new Date(timestamp + minutes * 60_000).toISOString();
  if (local.length !== 24) return instant;
  return local.slice(0, -1) + offset[0].slice(3);
}

export function localSchedule(schedule: SchedulerTimedSchedule, timeZone: string) {
  if (schedule.kind === "once" || schedule.kind === "timer")
    return { ...schedule, at: scheduleLocalInstant(schedule.at, timeZone) };
  if (schedule.kind === "interval")
    return { ...schedule, anchorAt: scheduleLocalInstant(schedule.anchorAt, timeZone) };
  return schedule;
}
