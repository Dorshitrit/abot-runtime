const periods = [
  { key: "today", label: "Today" },
  { key: "yesterday", label: "Yesterday" },
  { key: "week", label: "Previous 7 days" },
  { key: "older", label: "Older" },
];
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const month = new Intl.DateTimeFormat("en-US", { month: "short" });

function sessionDate({ updatedAt }) {
  if (!updatedAt) return null;
  const value = /^\d+$/u.test(updatedAt) ? Number(updatedAt) : updatedAt;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

// Project local date parts onto a uniform scale even across daylight-saving changes.
function calendarDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

function periodIndex(date, today) {
  if (!date) return 3;
  const age = today - calendarDay(date);
  if (age <= 0) return 0;
  if (age === 1) return 1;
  if (age <= 7) return 2;
  return 3;
}

export function sessionTimeLabel(session, now = Date.now()) {
  const date = sessionDate(session);
  if (!date) return "";
  const period = periodIndex(date, calendarDay(new Date(now)));
  if (period === 3) return `${date.getDate()} ${month.format(date)}`;
  if (period === 2) return weekday.format(date);
  return date.toTimeString().slice(0, 5);
}

export function sessionDateGroups(sessions, now = Date.now()) {
  if (!sessions.length) return [];
  const today = calendarDay(new Date(now));
  const groups = [];
  const ungrouped = [{ key: "conversations", label: "Conversations", sessions }];
  let previous = -1;
  let hasDate = false;
  for (const session of sessions) {
    const date = sessionDate(session);
    if (date) hasDate = true;
    const index = periodIndex(date, today);
    // A saved manual order can cross date boundaries. Never reorder it to fit headings.
    if (index < previous) return ungrouped;
    if (index !== previous) groups.push({ ...periods[index], sessions: [] });
    groups.at(-1).sessions.push(session);
    previous = index;
  }
  return hasDate ? groups : ungrouped;
}
