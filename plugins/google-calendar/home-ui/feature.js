import { accountChangeChannel, createAccountPreview } from "../../gmail/home-ui/account-preview.js";
import { createGoogleHomeTransport } from "../../gmail/home-ui/transport.js";
import { createGoogleDesktopWizard } from "../../gmail/home-ui/wizard.js";
import { renderCalendarTile } from "./tile.js";
import { createDayAgenda } from "./day-agenda.js";

function createCalendarApi(getApiBase, location) {
  const { request, ...account } = createGoogleHomeTransport({
    plugin: "google-calendar", label: "Google Calendar", getApiBase, location,
  });
  return { ...account,
    upcoming: (identity, signal) => request("upcoming", { query: { identity }, signal }),
    day: (identity, query, signal) => request("day", { body: { identity, ...query }, signal }) };
}

function emptyCalendar() {
  return { available: false, identity: "", setupUrl: "", events: null, partial: false,
    truncated: false, error: "" };
}

export function mountHome({ overview, getApiBase, api }) {
  const doc = overview.ownerDocument;
  api ??= createCalendarApi(getApiBase, doc.defaultView.location);
  const css = doc.createElement("link");
  css.rel = "stylesheet";
  css.href = "/plugin-home/google-calendar/home-ui/home.css";
  (doc.head || doc.body).append(css);
  const panel = doc.createElement("section");
  panel.hidden = true;
  panel.className = "home-panel google-calendar-home-tile";
  panel.setAttribute("aria-label", "Google Calendar");
  overview.append(panel);
  let shown, painted, focusAfterPaint;
  const wizard = createGoogleDesktopWizard({ doc, api, onConnected: () => preview.connected(),
    label: "Google Calendar", destination: "upcoming events", dialogClass: "google-calendar-setup" });
  const agenda = createDayAgenda({ api, paint: () => preview.paint(), denied: error => preview.discardDeniedContent(error) });
  const preview = createAccountPreview({ api, wizard, empty: emptyCalendar, display, load: api.upcoming, clearDetail: agenda.clear,
    channel: accountChangeChannel(doc, "google-calendar"),
    apply(state, data) {
      state.events = data.events.slice(0, 3);
      state.partial = data.partial === true;
      state.truncated = data.truncated === true;
    } });
  function closeAgenda() {
    if (!shown?.agenda) return;
    agenda.clear(shown);
    focusAfterPaint = "day";
    preview.paint();
  }
  const actions = { connect: () => shown && wizard.open(shown.setupUrl), disconnect: preview.disconnect,
    refresh: preview.retry, back: closeAgenda,
    openDay(day) {
      if (!shown?.identity) return;
      focusAfterPaint = day ? "date" : "back";
      agenda.open(shown, day);
    },
    more: () => shown?.agenda && agenda.load(shown) };
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || !shown?.agenda) return;
    event.preventDefault();
    closeAgenda();
  });

  function display(state) {
    shown = state;
    panel.hidden = !state;
    panel.classList.toggle("home-account-expanded", Boolean(state?.agenda));
    const key = state ? JSON.stringify(state) : "";
    if (key === painted) return;
    painted = key;
    const focused = doc.activeElement;
    const control = focusAfterPaint || (panel.contains(focused) && focused?.dataset?.calendarControl);
    focusAfterPaint = undefined;
    if (!state) panel.replaceChildren();
    else renderCalendarTile(panel, state, actions);
    if (control && !panel.hidden) {
      const controls = [...panel.querySelectorAll("button, a, input")];
      const target = controls.find(node => node.dataset.calendarControl === control)
        || (state.agenda && controls.find(node => node.dataset.calendarControl === "back"));
      target?.focus({preventScroll:true});
    }
  }
  return { update: preview.update };
}
