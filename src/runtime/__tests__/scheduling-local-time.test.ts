import { expect, test, vi } from "vitest";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import { localSchedule, scheduleLocalInstant } from "../capabilities/scheduling/local-time.js";
import type { RuntimeConfig } from "../ports.js";
import { schedulerGuardFixture } from "./support/scheduler-guard-fixture.js";

test.each([
  ["Europe/London", "2026-12-22T08:00:00.000Z", "2026-12-22T08:00:00.000+00:00"],
  ["Europe/London", "2027-06-12T08:00:00.000Z", "2027-06-12T09:00:00.000+01:00"],
  ["Asia/Jerusalem", "2026-12-22T08:00:00.000Z", "2026-12-22T10:00:00.000+02:00"],
  ["Asia/Jerusalem", "2027-06-12T22:00:00.123Z", "2027-06-13T01:00:00.123+03:00"],
  ["Asia/Kathmandu", "2026-12-22T00:00:00.123Z", "2026-12-22T05:45:00.123+05:45"],
  ["America/New_York", "2026-11-01T05:30:00.000Z", "2026-11-01T01:30:00.000-04:00"],
  ["America/New_York", "2026-11-01T06:30:00.000Z", "2026-11-01T01:30:00.000-05:00"],
])("projects %s at %s without changing the instant", (zone, instant, expected) => {
  expect(scheduleLocalInstant(instant, zone)).toBe(expected);
  expect(Date.parse(expected)).toBe(Date.parse(instant));
  expect(localSchedule({ kind: "timer", delayMs: 1200, at: instant }, zone))
    .toEqual({ kind: "timer", delayMs: 1200, at: expected });
  expect(localSchedule({ kind: "interval", everyMs: 1200, anchorAt: instant }, zone))
    .toEqual({ kind: "interval", everyMs: 1200, anchorAt: expected });
});

test("bare GMT from Intl yields a numeric local offset while explicit UTC stays canonical", () => {
  const instant = "2026-12-22T08:00:00.123Z";
  const parts = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts")
    .mockReturnValueOnce([{ type: "timeZoneName", value: "GMT" }]);
  try {
    expect(scheduleLocalInstant(instant, "Europe/London")).toBe("2026-12-22T08:00:00.123+00:00");
    expect(scheduleLocalInstant(instant, "UTC")).toBe(instant);
  } finally {
    parts.mockRestore();
  }
});

test("list, get and edits agree on local time while the job retains its instant and kind", async () => {
  const f = await schedulerGuardFixture();
  try {
    const timeZone = "Asia/Jerusalem";
    const job = await f.service.update(f.job.id, {
      timeZone, schedule: { kind: "once", at: "2026-12-22T10:00:00+02:00" },
    });
    const module = createSchedulingToolModule(
      f.service, { runtimeId: job.environmentId } as RuntimeConfig, async () => {},
    );
    const sessionId = "other-chat";
    const toolPermissionMode = "full_plus";
    async function invoke(action: string, fields: Record<string, unknown> = {}) {
      const params = { action, ...fields };
      const binding = await module.adapter!.executionBinding!(
        { tool: "schedules", params }, { sessionId, toolPermissionMode },
      );
      const result = await module.implementation(params, {
        sharedState: { currentSessionId: sessionId },
        executionAuthority: { toolPermissionMode, executionIdentity: binding.identity },
      });
      expect(result.ok, result.content).toBe(true);
      expect(result.content).not.toMatch(/"sessionId"|"requestId"|"resultMessageId"/);
      return JSON.parse(result.content);
    }
    const at = "2026-12-22T10:00:00.000+02:00";
    const before = { timeZone, schedule: { kind: "once", at }, nextRunAt: at };
    expect((await invoke("list")).jobs).toMatchObject([before]);
    expect((await invoke("get", { jobId: job.id })).job).toMatchObject(before);
    expect(await f.service.get(job.id)).toEqual(job);

    const moved = "2026-12-22T11:00:00.000+02:00";
    const update = await invoke("update", { jobId: job.id, scheduleKind: "once", at: moved });
    expect(update).toMatchObject({ timeZone, schedule: { kind: "once", at: moved }, nextRunAt: moved });
    expect(await f.service.get(job.id)).toMatchObject({
      sessionId: job.sessionId, schedule: { kind: "once", at: "2026-12-22T09:00:00.000Z" },
    });
    const weekly = await invoke("update", { jobId: job.id, scheduleKind: "weekly", weekdays: [2], at: "11:00" });
    expect(weekly.schedule).toEqual({ kind: "weekly", weekdays: [2], at: "11:00" });
    expect(weekly.nextRunAt).toMatch(/T11:00:00\.000\+02:00$/);
    expect((await invoke("list")).jobs).toEqual([weekly]);
  } finally {
    await f.service.stop();
  }
});
