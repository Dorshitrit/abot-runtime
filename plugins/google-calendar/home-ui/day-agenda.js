import { lostAccountAccess } from "../../gmail/home-ui/account-preview.js";

export function agendaDay(event) {
  if (event?.allDay) return event.start;
  const date = event ? new Date(event.start) : new Date();
  return new Intl.DateTimeFormat("sv-SE", {year: "numeric", month: "2-digit", day: "2-digit"}).format(date);
}

function compareDayEvents(a, b) {
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  return Date.parse(a.start) - Date.parse(b.start) || a.id.localeCompare(b.id);
}

export function createDayAgenda({ api, paint, denied }) {
  let request;

  function clear(state) {
    request?.abort();
    request = undefined;
    state.agenda = undefined;
  }

  async function load(state) {
    const agenda = state.agenda;
    if (!agenda || request) return;
    const controller = new AbortController();
    request = controller;
    agenda.loading = true;
    agenda.error = "";
    paint();
    try {
      const { day, timeZone, nextPageToken: pageToken } = agenda;
      const data = await api.day(state.identity, { day, timeZone, pageToken }, controller.signal);
      if (controller.signal.aborted) return;
      const items = new Map(agenda.events.map(event => [event.id, event]));
      for (const event of data.events) items.set(event.id, event);
      agenda.events = [...items.values()].sort(compareDayEvents);
      agenda.partial ||= data.partial;
      agenda.truncated ||= data.truncated;
      if (data.nextPageToken && agenda.visited.includes(data.nextPageToken)) {
        agenda.truncated = true;
        agenda.nextPageToken = undefined;
      } else {
        agenda.nextPageToken = data.nextPageToken;
        if (data.nextPageToken) agenda.visited.push(data.nextPageToken);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (lostAccountAccess(error)) { denied(error); return; }
      agenda.error = error.message;
    } finally {
      if (request === controller) {
        request = undefined;
        agenda.loading = false;
        paint();
      }
    }
  }

  function open(state, day = agendaDay(state.events?.[0])) {
    clear(state);
    state.agenda = { day, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      events: [], visited: [], partial: false, truncated: false };
    void load(state);
  }
  return { clear, open, load };
}
