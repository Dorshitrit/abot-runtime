import { accountErrorMessage, AccountMessage } from "../account/messages.cjs";
import { GmailMcpError } from "./gmail-read-errors.js";

export class GmailHomeError extends Error {
  constructor(readonly httpStatus: number, message: string) { super(message); }
}

export function homeReadErrorStatus(code: string) {
  if (code === "authorization_failed") return 401;
  if (["access_denied", "approval_required", "content_blocked"].includes(code)) return 403;
  return 502;
}

export function homeError(error: unknown): GmailHomeError {
  if (error instanceof GmailHomeError) return error;
  if (error instanceof GmailMcpError) return new GmailHomeError(homeReadErrorStatus(error.code), error.message);
  if (error instanceof Error && error.message === "gmail_private_storage_unavailable")
    return new GmailHomeError(403, accountErrorMessage(error, "Gmail"));
  if (error instanceof Error && error.message === "gmail_connection_changed")
    return new GmailHomeError(409, "The Gmail connection changed. Refresh to load its current status.");
  return new GmailHomeError(error instanceof AccountMessage ? 400 : 503, accountErrorMessage(error));
}

export async function homeResult<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw homeError(error); }
}
