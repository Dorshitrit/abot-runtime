import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { scheduleFormInput } from "../../web-ui/app/components/schedules/form.js";
import { resolveCalendarTime } from "../scheduler/calendar-time.js";

const formModule = new URL(
  "../../web-ui/app/components/schedules/form.js",
  import.meta.url,
).href;

function submitIntervalEdit(
  anchorAt: string,
  initialWallTime: string,
  editedWallTime = initialWallTime,
) {
  const script = `
    import { scheduleFormInput, scheduleUpdateInput } from ${JSON.stringify(formModule)};
    const original = { kind: "interval", everyMs: 30000, anchorAt: ${JSON.stringify(anchorAt)} };
    const data = new FormData();
    data.set("kind", "interval");
    data.set("seconds", "30");
    data.set("anchorAt", ${JSON.stringify(initialWallTime)});
    const initial = scheduleFormInput(data, original);
    data.set("seconds", "90");
    data.set("anchorAt", ${JSON.stringify(editedWallTime)});
    const current = scheduleFormInput(data, original);
    console.log(JSON.stringify(scheduleUpdateInput(current, initial)));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
      env: { ...process.env, TZ: "America/New_York" },
      encoding: "utf8",
    }),
  ) as { schedule: { kind: string; everyMs: number; anchorAt?: string } };
}

describe("new schedule time zone", () => {
  it.each([
    ["Asia/Jerusalem", "2027-01-04T09:00", "2027-01-04T07:00:00.000Z"],
    ["Asia/Jerusalem", "2027-07-04T09:00", "2027-07-04T06:00:00.000Z"],
    ["Asia/Kathmandu", "2027-07-04T00:10", "2027-07-03T18:25:00.000Z"],
    ["America/New_York", "2026-11-01T01:30", "2026-11-01T05:30:00.000Z"],
  ])("uses the selected %s zone for %s and follows the scheduler's calendar rule", (zone, wallTime, instant) => {
    const [date, at] = wallTime.split("T");
    const [year, month, day] = date.split("-").map(Number);
    expect(resolveCalendarTime({ year, month, day }, at, zone)).toBe(Date.parse(instant));
    const data = new FormData();
    data.set("timeZone", zone);
    data.set("kind", "once");
    data.set("onceAt", wallTime);
    expect(scheduleFormInput(data)).toMatchObject({ timeZone: zone, schedule: { at: instant } });
    data.set("kind", "interval");
    data.set("seconds", "60");
    data.set("anchorAt", wallTime);
    expect(scheduleFormInput(data).schedule).toEqual({ kind: "interval", everyMs: 60_000, anchorAt: instant });
  });

  it("rejects a missing local time and permits overriding the schedule zone", () => {
    const data = new FormData();
    data.set("kind", "once");
    data.set("onceAt", "2026-03-08T02:30");
    data.set("timeZone", "America/New_York");
    expect(() => scheduleFormInput(data)).toThrow("does not exist");
    data.set("timeZone", "Unknown/Zone");
    expect(() => scheduleFormInput(data)).toThrow("valid schedule time zone");
    data.set("timeZone", "UTC");
    expect(scheduleFormInput(data).schedule).toEqual({ kind: "once", at: "2026-03-08T02:30:00.000Z" });
  });
});

describe("interval editor anchor preservation", () => {
  it.each([
    ["2026-09-06T14:10:32.456Z", "2026-09-06T10:10"],
    ["2026-11-01T06:30:32.456Z", "2026-11-01T01:30"],
    ["2026-11-01T01:30:32.456-05:00", "2026-11-01T01:30"],
  ])(
    "keeps exact untouched anchor %s when the interval duration changes",
    (anchorAt, wallTime) => {
      expect(submitIntervalEdit(anchorAt, wallTime)).toEqual({
        schedule: { kind: "interval", everyMs: 90_000, anchorAt },
      });
    },
  );

  it("uses the edited device-local time when the anchor actually changes", () => {
    expect(
      submitIntervalEdit(
        "2026-11-01T06:30:32.456Z",
        "2026-11-01T01:30",
        "2026-11-01T02:15",
      ),
    ).toEqual({
      schedule: {
        kind: "interval",
        everyMs: 90_000,
        anchorAt: "2026-11-01T07:15:00.000Z",
      },
    });
  });

  it("allows explicitly clearing the anchor to request a new automatic anchor", () => {
    expect(
      submitIntervalEdit("2026-11-01T06:30:32.456Z", "2026-11-01T01:30", ""),
    ).toEqual({
      schedule: { kind: "interval", everyMs: 90_000 },
    });
  });
});
