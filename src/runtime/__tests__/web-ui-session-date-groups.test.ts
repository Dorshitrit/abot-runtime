import { describe, expect, test } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { sessionDateGroups, sessionTimeLabel } from "../../web-ui/app/lib/session-date-groups.js";

describe("conversation dates", () => {
  const now = new Date(2026, 11, 29, 19, 30).getTime();
  const at = (day: number, hour = 9) => ({ updatedAt: new Date(2026, 11, day, hour, 5).getTime() });

  test("matches the same local date boundaries for headings and row labels", () => {
    const sessions = [at(29), at(28, 23), at(27), at(22), at(21)];
    expect(sessionDateGroups(sessions, now)).toEqual([
      { key: "today", label: "Today", sessions: [sessions[0]] },
      { key: "yesterday", label: "Yesterday", sessions: [sessions[1]] },
      { key: "week", label: "Previous 7 days", sessions: sessions.slice(2, 4) },
      { key: "older", label: "Older", sessions: [sessions[4]] },
    ]);
    expect(sessions.map((session) => sessionTimeLabel(session, now))).toEqual([
      "09:05", "23:05", "Sun", "Tue", "21 Dec",
    ]);
  });

  test("uses local calendar days across year and clock changes, including serialized values", () => {
    for (const [year, month, day] of [[2027, 0, 1], [2026, 2, 9], [2026, 10, 2]]) {
      const midnight = new Date(year, month, day).getTime();
      const prev = new Date(year, month, day - 1, 0, 5);
      const sessions = [{ updatedAt: prev.toISOString() }, { updatedAt: String(prev.getTime()) }];
      expect(sessionDateGroups(sessions, midnight)).toEqual([{ key: "yesterday", label: "Yesterday", sessions }]);
      expect(sessionTimeLabel(sessions[0], midnight)).toBe("00:05");
    }
  });

  test("preserves manual order within and across periods without duplicating headings", () => {
    const same = [at(29, 4), at(29, 9)];
    expect(sessionDateGroups(same, now)).toEqual([{ key: "today", label: "Today", sessions: same }]);
    const mixed = [at(29), at(20), at(28), at(29, 4)];
    expect(sessionDateGroups(mixed, now)).toEqual([{ key: "conversations", label: "Conversations", sessions: mixed }]);
  });

  test("keeps missing dates readable without inventing a time", () => {
    expect(sessionDateGroups([], now)).toEqual([]);
    const sessions = [{}, { updatedAt: "unknown" }, { updatedAt: null }];
    expect(sessionDateGroups(sessions, now)).toEqual([{ key: "conversations", label: "Conversations", sessions }]);
    for (const session of sessions) expect(sessionTimeLabel(session, now)).toBe("");
  });
});
