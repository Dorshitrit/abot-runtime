import store from "../account/connection.cjs";
import { authorizeCalendar, getCalendarAccessToken } from "../account/oauth.cjs";
import { createGoogleHomePreview } from "../../gmail/source/google-home-preview.js";
import { homeResult } from "./home-error.js";
import { createHomeSetup } from "./home-setup.js";
import { readUpcomingEvents } from "./home-upcoming.js";
import { calendarDayQuery, readCalendarDay } from "./home-day.js";

export function createCalendarHomeService(root: string, options: { authorize?: typeof authorizeCalendar; fetchImpl?: typeof fetch } = {}) {
  const lifetime = new AbortController();
  const reader = createGoogleHomePreview(root, lifetime.signal, store, getCalendarAccessToken, options.fetchImpl ?? fetch, readUpcomingEvents);
  const setup = createHomeSetup(root, lifetime.signal, options.authorize, reader.discardRetired);
  return {
    ...setup, upcoming: (identity: string, signal?: AbortSignal) => homeResult(() => reader.preview(identity, signal)),
    day: (identity: string, input: Parameters<typeof calendarDayQuery>[0], signal?: AbortSignal) => homeResult(() => {
      const query = calendarDayQuery(input);
      return reader.read(identity, signal, context => readCalendarDay(context, query));
    }),
    dispose: () => lifetime.abort(),
  };
}
