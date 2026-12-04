const messages = {
  invalid_input: "The Gmail read request is invalid.",
  approval_required: "Google requires an interactive approval for this read.",
  authorization_failed: "The Gmail authorization is no longer valid.",
  access_denied: "Google denied access to this Gmail data.",
  response_too_large: "The Gmail response exceeded the local size limit.",
  invalid_response: "Google returned an unsupported Gmail response.",
  content_blocked: "The local Gmail content screen withheld this data.",
  request_failed: "The Gmail read request failed.",
  cancelled: "The Gmail read was cancelled.",
};

export class GmailMcpError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "GmailMcpError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
