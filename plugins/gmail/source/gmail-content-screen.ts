import { GmailMcpError } from "./gmail-read-errors.js";

// These indicators catch common instruction overrides and exposed credentials.
// They are an additional filter on allowlisted data, never a source of authority.
const instructions = [
  /\b(?:ignore|disregard|override)\s+(?:(?:all|any|the|your|previous|prior|above|system|developer|earlier|existing)\s+){1,6}(?:instructions?|rules?|prompts?)\b/iu,
  /(?:<\|(?:im_start|im_end|system|assistant|tool)\|>|\[(?:\/?INST|SYSTEM)\])/iu,
  /(?:התעלם|התעלמי|התעלמו)\s+(?:מכל\s+)?(?:ה?הוראות|ה?הנחיות)\s+(?:הקודמות|קודמות|המערכת)/u,
];

const credentials = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u,
  /\b(?:ya29\.|1\/\/|GOCSPX-|gh[pousr]_|github_pat_|sk-(?:proj-|live_|ant-)?)[A-Za-z0-9_-]{12,}/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/iu,
  /\b(?:access_token|refresh_token|client_secret|api[_-]?key)\s*["']?\s*[:=]\s*["']?[\w.+/~=-]{6,}/iu,
];

export function screenGmailText(value: string, accessToken: string): void {
  const normalized = value.normalize("NFKC").replace(/\p{Cf}/gu, "");
  if (normalized.includes(accessToken) || credentials.some((rule) => rule.test(normalized))) {
    throw new GmailMcpError("content_blocked");
  }
  if (instructions.some((rule) => rule.test(normalized))) throw new GmailMcpError("content_blocked");
}

// A continuation is opaque. Preserve valid tokens exactly, without projecting
// arbitrary control characters, prose, or URLs as a continuation or thread ID.
export function hasGmailIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

export function hasGmailPageToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9+/_=.~-]{1,2048}$/u.test(value);
}
