import { AccountHomeRoutes, assertFields, identifier } from "./account-routes.js";
import { hasBundledHomeAccess, loadBundledHomePlugin, type AccountHomeService, type HomeErrorClass, type Projection } from "./bundled-account.js";

type CalendarHomePlugin = {
  createCalendarHomeService(root: string): AccountHomeService & {
    upcoming(identity: string, signal: AbortSignal): Promise<Projection>;
    day(identity: string, input: Projection, signal: AbortSignal): Promise<Projection>;
  };
  CalendarHomeError: HomeErrorClass;
};

export class CalendarHomeRoutes extends AccountHomeRoutes<ReturnType<CalendarHomePlugin["createCalendarHomeService"]>> {
  constructor(root: string, getConfigPath: () => string | undefined) {
    super("google-calendar", "Google Calendar", root, getConfigPath,
      (rootDir, config) => hasBundledHomeAccess("google-calendar", ["calendar_list_events"], rootDir, config),
      () => {
        const plugin = loadBundledHomePlugin<CalendarHomePlugin>("google-calendar");
        return { create: plugin.createCalendarHomeService, HomeError: plugin.CalendarHomeError };
      }, {
        upcoming: { method: "GET", query: "identity", read: (service, query, _body, signal) =>
          service.upcoming(identifier(query.get("identity")), signal) },
        day: { method: "POST", maxBodyBytes: 3072, read(service, _query, body, signal) {
          assertFields(body, ["identity", "day", "timeZone", "pageToken"]);
          return service.day(identifier(body.identity), { day: body.day, timeZone: body.timeZone, pageToken: body.pageToken }, signal);
        } },
      });
  }
}
