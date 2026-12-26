import type { RawModelRepairHintInput } from "../model/invoke-raw-step.js";

export function buildWorkerCapabilityPayloadRepairHint(
  input: RawModelRepairHintInput,
): string {
  const issue = input.issues[0];
  return [
    "The rejected payload never reached a tool, changed a file or went to the user.",
    "Fix only the payload. Keep its objective, capability, target and controls unchanged.",
    `Repair attempt: ${input.repairAttempt}.`,
    `Validation issue: ${issue?.message ?? "Return the complete required payload."} (${issue?.code ?? "payload_output_invalid"}).`,
    issue?.code === "payload_model_output_invalid"
      ? "Return only one valid JSON value in the required format. Omit explanations and Markdown fences."
      : issue?.code === "payload_body_too_small"
        ? "Return only the complete, non-empty payload. Include explanations or Markdown fences only if required in the payload."
        : issue?.code === "payload_body_too_large"
          ? "Fit the complete payload within its byte limit. Trim only unnecessary repetition or padding. Include explanations or Markdown fences only if required in the payload."
          : "Return only the complete payload without unnecessary repetition or padding. Include explanations or Markdown fences only if required in the payload.",
  ].join("\n");
}
