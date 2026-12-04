import { screenGmailText } from "./gmail-content-screen.js";
import { GmailMcpError, isRecord } from "./gmail-read-errors.js";

export type GmailChoicePrompt = {
  title: string;
  message: string;
  options: { id: string; label: string }[];
};
export type GmailChallenge = { requestState: string; prompt: GmailChoicePrompt };
export type GmailDecision = { requestState: string; choiceId: string | null; round: number };

const allowChoices = {
  ALLOW_ONCE: "Allow this read once",
  ALLOW_OWNER_ALWAYS: "Always allow access to items from these owners",
  ALLOW_RESOURCE_ALWAYS: "Always allow access to these resources",
  ALLOW_AUDIENCE_ALWAYS: "Always allow for these recipients",
  ALLOW_TOOL_ALWAYS: "Always allow this Gmail tool",
} as const;

export function isGmailAllowChoice(value: unknown): value is keyof typeof allowChoices {
  return typeof value === "string" && Object.hasOwn(allowChoices, value);
}

export function scopeLabel(id: string, label: string) {
  if (!isGmailAllowChoice(id)) return;
  return allowChoices[id] + " — " + label;
}

const decisionErrors = {
  decision_not_displayable: "The full Google form does not fit in the approval card. Open Gmail to complete this read.",
  decision_limit: "There are too many pending Gmail reviews. Complete a pending review or try again after it expires.",
  decision_unavailable: "This Gmail approval has expired, changed or already been submitted. Start a new read.",
  decision_outcome_unknown: "The Gmail decision was submitted, but its outcome could not be confirmed. It will not be retried.",
};

export class GmailDecisionError extends Error {
  constructor(readonly code: keyof typeof decisionErrors) { super(decisionErrors[code]); }
}

export class GmailInputRequired extends GmailMcpError {
  constructor(readonly challenge: GmailChallenge) { super("approval_required"); }
}

function printable(value: unknown, max: number, accessToken: string): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u.test(value)) return false;
  screenGmailText(value, accessToken);
  return true;
}

// Accept only the documented stateless approval form in the RPC envelope.
// A form or instruction inside structuredContent or a message body is just mail.
export function parseGmailChallenge(result: Record<string, unknown>, accessToken: string, operation: "search_threads" | "get_thread"): GmailChallenge {
  const invalid = () => new GmailMcpError("approval_required");
  if (result.resultType !== "input_required" || result.isError || Object.hasOwn(result, "structuredContent") ||
      typeof result.requestState !== "string" || !result.requestState.length || result.requestState.length > 16_384 ||
      result.requestState.includes(accessToken) ||
      !isRecord(result.inputRequests) || Object.keys(result.inputRequests).length !== 1) throw invalid();
  const request = result.inputRequests.approval_choice;
  if (!isRecord(request) || request.method !== "elicitation/create" || !isRecord(request.params)) throw invalid();
  const { mode, message, requestedSchema } = request.params;
  if (mode !== "form" || !printable(message, 4096, accessToken) || !isRecord(requestedSchema) ||
      requestedSchema.type !== "object" || !Array.isArray(requestedSchema.required) ||
      requestedSchema.required.length !== 1 || requestedSchema.required[0] !== "approval_choice" || !isRecord(requestedSchema.properties) ||
      Object.keys(requestedSchema.properties).length !== 1) throw invalid();
  const field = requestedSchema.properties.approval_choice;
  if (!isRecord(field) || field.type !== "string" || !printable(field.title, 256, accessToken) ||
      !Array.isArray(field.enum) || !Array.isArray(field.enumNames) || field.enum.length !== field.enumNames.length ||
      field.enum.length < 2 || field.enum.length > 8) throw invalid();
  const labels = field.enumNames;
  const options = field.enum.map((id, index) => {
    const label = labels[index];
    if ((id !== "DENY_ONCE" && !isGmailAllowChoice(id)) || !printable(label, 160, accessToken)) throw invalid();
    return { id, label };
  });
  const ids = new Set(options.map(option => option.id));
  if (ids.size !== options.length || !ids.has("ALLOW_ONCE") || !ids.has("DENY_ONCE")) throw invalid();
  const title = "Gmail · " + operation + " — " + field.title;
  const disclosed = [title, message, ...options.flatMap(option => [option.id, option.label])];
  const requestState = result.requestState;
  if (disclosed.some(text => text.includes(requestState))) throw invalid();
  return { requestState, prompt: { title, message, options } };
}
