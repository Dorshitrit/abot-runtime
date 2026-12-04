import { homeReadErrorStatus } from "../../gmail/source/home-error.js";
import { accountErrorMessage, AccountMessage } from "../../gmail/account/messages.cjs";
import { CalendarMcpError } from "./calendar-mcp.js";

export class CalendarHomeError extends Error {
  constructor(readonly httpStatus: number, message: string) { super(message); }
}

export function homeError(error: unknown): CalendarHomeError {
  if (error instanceof CalendarHomeError) return error;
  if (error instanceof CalendarMcpError) return new CalendarHomeError(homeReadErrorStatus(error.code), error.message);
  if (error instanceof Error && error.message === "gmail_private_storage_unavailable")
    return new CalendarHomeError(403, accountErrorMessage(error, "Calendar"));
  if (error instanceof Error && error.message === "calendar_connection_changed")
    return new CalendarHomeError(409, "The Calendar connection changed. Refresh to load its current status.");
  return new CalendarHomeError(error instanceof AccountMessage ? 400 : 503, accountErrorMessage(error, "Calendar"));
}

export async function homeResult<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw homeError(error); }
}
