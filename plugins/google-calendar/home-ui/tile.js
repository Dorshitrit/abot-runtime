import { retryTime } from "../../gmail/home-ui/account-preview.js";
import { accountCardContent, accountEmptyState } from "../../gmail/home-ui/account-card.js";
import { agendaDay } from "./day-agenda.js";

const dateOptions = { year: "numeric", month: "short", day: "numeric" };
const civilDate = new Intl.DateTimeFormat(undefined, { ...dateOptions, timeZone: "UTC" });
const localTime = new Intl.DateTimeFormat(undefined, {
  ...dateOptions, hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const hours = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function validDate(value) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function dateSpan(formatter, start, end) {
  return end && end > start ? formatter.formatRange(start, end) : formatter.format(start);
}

export function eventWhen(event) {
  const start = validDate(event.start);
  if (!start) return "Date unavailable";
  const end = validDate(event.end);
  if (!event.allDay) return dateSpan(localTime, start, end);
  const lastDay = end && new Date(end.getTime() - 86_400_000);
  return dateSpan(civilDate, start, lastDay) + " · All day";
}

function eventHours(event) {
  if (event.allDay) return "All day";
  const start = validDate(event.start), end = validDate(event.end);
  if (!start || (end && start.toDateString() !== end.toDateString())) return eventWhen(event);
  return dateSpan(hours, start, end);
}

function node(doc, tag, text, className) {
  const element = doc.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function action(doc, label, id, handler) {
  const button = node(doc, "button", label, "home-text-button");
  button.type = "button";
  button.dataset.calendarControl = id;
  button.addEventListener("click", handler);
  return button;
}

function coverage(state) {
  if (state.truncated) return "More events may be available than are shown here.";
  return state.partial ? "Google may omit some events." : "";
}

function addNotice(container, text, role = "status") {
  if (!text) return;
  const notice = node(container.ownerDocument, "p", text, "calendar-notice");
  notice.setAttribute("role", role);
  container.append(notice);
}

function title(doc, event) {
  const text = node(doc, "strong", event.title || "(Untitled event)");
  text.dir = "auto";
  return text;
}

function showUpcoming(body, events) {
  const doc = body.ownerDocument, [next, ...following] = events;
  const hero = node(doc, "div", undefined, "calendar-next-event");
  const day = agendaDay(next), date = new Date(day + "T00:00:00Z");
  const stamp = node(doc, "time", undefined, "calendar-date-stamp");
  stamp.dateTime = day;
  const civil = part => date.toLocaleDateString(undefined, { timeZone: "UTC", ...part });
  stamp.append(node(doc, "span", civil({ month: "short" })), node(doc, "strong", civil({ day: "numeric" })),
    node(doc, "small", civil({ weekday: "short" })));
  const details = node(doc, "div", undefined, "calendar-event-heading");
  details.append(node(doc, "span", "Next event", "calendar-kicker"), title(doc, next), node(doc, "span", eventHours(next)));
  hero.append(stamp, details);
  body.append(hero);
  if (!following.length) return;
  const list = node(doc, "ul", undefined, "calendar-event-list");
  list.setAttribute("aria-label", "Coming up");
  for (const event of following) {
    const item = node(doc, "li");
    const when = agendaDay(event) === day ? eventHours(event) : eventWhen(event);
    item.append(node(doc, "small", when), title(doc, event));
    list.append(item);
  }
  body.append(node(doc, "span", "Coming up", "calendar-kicker"), list);
}

function showAgenda(body, agenda, actions) {
  const doc = body.ownerDocument;
  const nav = node(doc, "div", undefined, "calendar-day-controls");
  nav.append(action(doc, "← Back to overview", "back", actions.back));
  const picker = node(doc, "input");
  picker.type = "date";
  picker.dataset.calendarControl = "date";
  picker.setAttribute("aria-label", "Agenda date");
  picker.value = agenda.day;
  picker.addEventListener("change", () => { if (picker.value) actions.openDay(picker.value); });
  nav.append(picker);
  const date = new Date(agenda.day + "T00:00:00Z");
  body.append(nav, node(doc, "h3", date.toLocaleDateString(undefined, { timeZone: "UTC",
    weekday: "long", year: "numeric", month: "long", day: "numeric" })));
  const count = agenda.events.length;
  if (count) {
    const qualifier = agenda.nextPageToken || agenda.truncated ? "+" : "";
    body.append(node(doc, "small", count + qualifier + (count === 1 && !qualifier ? " event" : " events") + " · " + agenda.timeZone));
    const list = node(doc, "ol", undefined, "calendar-event-list calendar-day-events");
    list.setAttribute("aria-label", "Day agenda");
    for (const event of agenda.events) {
      const row = node(doc, "li");
      row.append(node(doc, "span", eventHours(event)), title(doc, event));
      list.append(row);
    }
    body.append(list);
  }
  if (agenda.loading) addNotice(body, "Loading day agenda…");
  if (agenda.error) addNotice(body, agenda.error, "alert");
  if (!count && !agenda.loading && !agenda.error) addNotice(body, "No events to display for this day.");
  addNotice(body, coverage(agenda));
  if (!agenda.loading && (agenda.error || agenda.nextPageToken))
    body.append(action(doc, agenda.error ? "Try again" : "Load more events", "more", actions.more));
}

export function renderCalendarTile(panel, state, actions) {
  const doc = panel.ownerDocument;
  const body = accountCardContent(panel, { service: "Google Calendar", identity: state.identity,
    url: "https://calendar.google.com/calendar/", disconnect: actions.disconnect }, "calendar-tile-body");
  if (state.error) {
    addNotice(body, state.error, "alert");
    body.append(state.retryAt ? node(doc, "small", retryTime(state.retryAt)) : action(doc, "Try again", "retry", actions.refresh));
    if (!state.identity) return;
  }
  if (!state.identity) {
    body.append(accountEmptyState(doc, {title: "No calendar connected", detail: "Read-only access to your calendar.",
      label: "Connect Google Calendar", connect: actions.connect}));
    return;
  }
  if (state.agenda) { showAgenda(body, state.agenda, actions); return; }
  if (state.events?.length) showUpcoming(body, state.events);
  else if (!state.error) {
    const empty = coverage(state) ? "No events to display" : "No upcoming events.";
    addNotice(body, state.events ? empty : "Loading upcoming events…");
  }
  addNotice(body, coverage(state));
  const day = action(doc, "View day agenda →", "day", () => actions.openDay());
  day.className = "calendar-open-day";
  body.append(day);
}
