import { ROLE_CALL_RESULT_MAX_LENGTH } from "../role-calls/contracts.js";

export const OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH = 512;

export function summarizeObservation(input: string): string {
  const normalized = input.trim();
  if (normalized.length <= ROLE_CALL_RESULT_MAX_LENGTH) return normalized;
  const preview = normalized
    .slice(0, OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/u, "");
  const omittedCharacters = normalized.length - preview.length;
  return `The observation returned ${normalized.length} characters of result data. Output preview (${preview.length} characters; ${omittedCharacters} omitted from this preview):\n${preview}`;
}
