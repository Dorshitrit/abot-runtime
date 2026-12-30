import type { ProviderStreamReason } from "../protocol/provider-failure-message.js";
import { isPlainObject } from "../structured-output/format-contract.js";

// Normalized events and RAW errors keep their existing shape and diagnostic text.
// Only a recognized provider frame can establish a reason, never an error string.
const reasons = new WeakMap<object, ProviderStreamReason>();

export function markStreamRejection<T extends object>(event: T, detail: unknown): T {
  const reason = classifyStreamRejection(detail);
  if (reason) reasons.set(event, reason);
  return event;
}

export function collectedStreamError(event: object, error: Error): Error {
  const reason = reasons.get(event);
  if (reason) reasons.set(error, reason);
  return error;
}

export function streamRejectionReason(value: unknown): ProviderStreamReason | undefined {
  if (!value || typeof value !== "object") return undefined;
  return reasons.get(value);
}

function classifyStreamRejection(detail: unknown): ProviderStreamReason | undefined {
  if (!isPlainObject(detail)) return undefined;
  switch (detail.code ?? detail.type) {
    case "invalid_api_key":
    case "authentication_error": return "authentication";
    case "rate_limit_error":
    case "rate_limit_exceeded": return "rate_limit";
    case "insufficient_quota":
    case "usage_limit_reached":
    case "billing_error": return "quota";
    case "overloaded_error":
    case "server_error": return "unavailable";
    case "model_not_found": return "model_not_found";
    case "permission_error": return "permission";
    default: return undefined;
  }
}
