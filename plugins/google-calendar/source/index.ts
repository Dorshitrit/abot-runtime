import { defineRuntimePlugin, failureResult } from "../../../src/plugin-sdk/index.js";
import { readConnectionIdentity } from "../account/connection.cjs";
import { createCalendarHomeService } from "./home-service.js";
import { CalendarHomeError } from "./home-error.js";
import { operations } from "./calendar-read-input.js";
import { createCalendarHandler } from "./read-handler.js";

const unavailable = async () => failureResult({
  errorCode: "calendar_connection_required", message: "Connect Google Calendar locally and start a new request.",
});

function availableIdentity(root: string) {
  try { return readConnectionIdentity(root); }
  catch { return undefined; }
}

const calendarPlugin = defineRuntimePlugin(({ rootDir }) => ({
  handlers: Object.fromEntries(operations.map(operation => ["calendar_" + operation, unavailable])),
  async discoverCapabilities(selected) {
    return availableIdentity(rootDir) ? selected.map(({ definition }) => definition.name) : [];
  },
  async prepareRequest(selected) {
    const identity = availableIdentity(rootDir);
    if (!identity) return [];
    return selected.map(module => ({
      ...module,
      adapter: { executionBinding() {
        if (availableIdentity(rootDir) !== identity) throw new Error("The Google Calendar connection changed. Start a new request.");
        return { identity };
      } },
      implementation: createCalendarHandler(rootDir, identity, module.definition.name),
    }));
  },
}));

export default Object.assign(calendarPlugin, { createCalendarHomeService, CalendarHomeError });
