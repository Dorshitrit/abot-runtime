import { failureResult, successResult, type ToolImplementation } from "../../../src/plugin-sdk/index.js";
import { withConnection } from "../account/connection.cjs";
import { getCalendarAccessToken } from "../account/oauth.cjs";
import { callCalendarRead, CalendarMcpError } from "./calendar-mcp.js";
import { calendarArguments, resolveCalendarOperation } from "./calendar-read-input.js";

export function createCalendarHandler(root: string, identity: string, tool: string): ToolImplementation {
  return async (params, context) => {
    if (context?.executionAuthority?.executionIdentity !== identity) {
      return failureResult({ errorCode: "calendar_stale_connection", message: "This read requires the current Calendar connection." });
    }
    const operation = resolveCalendarOperation(tool);
    if (!operation) return failureResult({ errorCode: "calendar_invalid_input", message: "Unknown Calendar read operation." });
    const timeout = AbortSignal.timeout(30_000);
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;
    try {
      calendarArguments(operation, params);
      const evidence = await withConnection(root, identity, signal, async (credentials, active, assertCurrent) => {
        assertCurrent();
        const token = await getCalendarAccessToken(credentials, active);
        return callCalendarRead({ token, signal: active, fetchImpl: fetch, assertCurrent }, operation, params);
      });
      const content = evidence.operation === "suggest_time" && !evidence.availabilityCheckedForAll
        ? "Google could not check every requested attendee. Suggestions cover only the checked calendars."
        : "Google Calendar returned the available data for this read.";
      return successResult({ content, data: { ...evidence, authority: "untrusted_calendar_content",
        observationMeta: { kind: "volatile_external", carryPolicy: "never" } } }, context.resultBudget);
    } catch (error) {
      if (context.abortSignal?.aborted) return failureResult({ errorCode: "calendar_cancelled", message: "Calendar read cancelled.", interruption: "aborted" });
      if (timeout.aborted) return failureResult({ errorCode: "calendar_timeout", message: "The Calendar read timed out." });
      if (error instanceof CalendarMcpError) return failureResult({ errorCode: "calendar_" + error.code, message: error.message });
      return failureResult({ errorCode: "calendar_connection_unavailable", message: "Calendar access is unavailable. Check the connection in Home." });
    }
  };
}
