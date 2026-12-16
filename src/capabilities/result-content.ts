/** A single independent text, shared by producers, the SDK and the runtime. */
export interface ResultContent {
  content: string;
  summary?: string;
}

export const RESULT_SUMMARY_MAX_LENGTH = 8_192;

export function isValidResultSummary(summary: unknown): boolean {
  return summary === undefined ||
    (typeof summary === "string" && !!summary.trim() && summary.length <= RESULT_SUMMARY_MAX_LENGTH);
}

type TextFields = { content?: unknown; summary?: unknown };

function hasText(value: TextFields): boolean {
  return typeof value.content === "string" && isValidResultSummary(value.summary);
}

/** Check the text contract without interpreting the operation or its metadata. */
export function hasValidResultContent(value: TextFields & { change?: unknown }): boolean {
  if (!hasText(value)) return false;
  const change = value.change;
  if (change === undefined) return true;
  if (!change || typeof change !== "object" || Array.isArray(change)) return false;
  const prototype = Object.getPrototypeOf(change);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(change).every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(change, key);
    return (key === "content" || key === "summary") && descriptor?.enumerable && "value" in descriptor;
  }) && hasText(change);
}
