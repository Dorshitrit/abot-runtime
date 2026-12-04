import {
  ROLE_CAPABILITY_REFERENCE_DATA_MAX_LENGTH,
  ROLE_CALL_RESULT_MAX_LENGTH,
} from "../role-calls/contracts.js";

const OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH = 512;

export function projectObservationOutput(
  input: string,
  directRoot = false,
): Readonly<{
  summary: string;
  referenceData?: string;
}> {
  const normalized = input.trim();
  if (normalized.length <= ROLE_CALL_RESULT_MAX_LENGTH) {
    return Object.freeze({ summary: normalized });
  }
  if (directRoot) {
    return Object.freeze({
      summary:
        "The capability result is available in the canonical direct execution result.",
    });
  }
  const preview = normalized
    .slice(0, OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/u, "");
  const omittedCharacters = normalized.length - preview.length;
  const hasBoundedReferenceData =
    normalized.length <= ROLE_CAPABILITY_REFERENCE_DATA_MAX_LENGTH;
  return Object.freeze({
    summary: `The observation returned ${normalized.length} characters of result data. Output preview (${preview.length} characters; ${omittedCharacters} omitted from this preview):\n${preview}`,
    ...(hasBoundedReferenceData ? { referenceData: normalized } : {}),
  });
}
