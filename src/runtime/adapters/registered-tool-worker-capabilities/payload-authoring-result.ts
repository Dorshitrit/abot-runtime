import type { WorkerCapabilityPayloadAuthoringResult } from "../../orchestration/worker-capabilities/index.js";
import { normalizePayloadBody } from "../../orchestration/worker-capabilities/payload-body-normalization.js";
import { isPlainRecord } from "./values.js";
import { normalizePayloadTimeoutFailure } from "./payload-authoring-failure.js";

export function normalizePayloadAuthoringResult(
  input: unknown,
  minBytes: number,
  maxBytes: number,
  responseFormat?: "json" | Readonly<Record<string, unknown>>,
):
  | WorkerCapabilityPayloadAuthoringResult
  | Readonly<{ status: "failed"; code: "payload_author_result_invalid" }> {
  if (isPlainRecord(input) && input.status === "failed" && input.code === "payload_model_timed_out") {
    return normalizePayloadTimeoutFailure(input) ?? Object.freeze({ status: "failed", code: "payload_author_result_invalid" });
  }
  if (isPlainRecord(input) && input.status === "failed" &&
      input.code === "payload_context_budget_exceeded" && Object.hasOwn(input, "inputBudget")) {
    const budget = input.inputBudget;
    if (
      Object.keys(input).length !== 3 || !isPlainRecord(budget) || Object.keys(budget).length !== 3 ||
      !isTokenCount(budget.inputTokens) || !isTokenCount(budget.availableInputTokens) ||
      (budget.availableInputTokens > 0 && budget.inputTokens <= budget.availableInputTokens) ||
      (budget.measurement !== "measured" && budget.measurement !== "estimated")
    ) {
      return Object.freeze({ status: "failed", code: "payload_author_result_invalid" });
    }
    return Object.freeze({
      status: "failed", code: "payload_context_budget_exceeded",
      inputBudget: Object.freeze({
        inputTokens: budget.inputTokens, availableInputTokens: budget.availableInputTokens, measurement: budget.measurement,
      }),
    });
  }
  if (!isPlainRecord(input) || Object.keys(input).length !== 2) {
    return Object.freeze({
      status: "failed" as const,
      code: "payload_author_result_invalid" as const,
    });
  }
  if (input.status === "authored" && typeof input.body === "string") {
    const normalized = normalizePayloadBody(input.body, responseFormat);
    if (!normalized.ok) {
      return Object.freeze({
        status: "failed" as const,
        code: "payload_model_output_invalid" as const,
      });
    }
    const body = normalized.body;
    const payloadBytes = Buffer.byteLength(body, "utf8");
    if (payloadBytes < minBytes) {
      return Object.freeze({
        status: "failed" as const,
        code: "payload_body_too_small" as const,
      });
    }
    if (payloadBytes <= maxBytes) {
      return Object.freeze({ status: "authored" as const, body });
    }
  }
  if (input.status === "failed" && isPayloadAuthorFailureCode(input.code)) {
    return Object.freeze({ status: "failed" as const, code: input.code });
  }
  return Object.freeze({
    status: "failed" as const,
    code: "payload_author_result_invalid" as const,
  });
}

function isPayloadAuthorFailureCode(
  input: unknown,
): input is Extract<
  WorkerCapabilityPayloadAuthoringResult,
  { status: "failed" }
>["code"] {
  return (
    input === "payload_context_invalid" ||
    input === "payload_compaction_budget_exceeded" ||
    input === "payload_context_budget_exceeded" ||
    input === "payload_model_unavailable" ||
    input === "payload_model_invocation_failed" ||
    input === "payload_output_limit_exceeded" ||
    input === "payload_model_output_invalid" ||
    input === "payload_body_too_small" ||
    input === "payload_body_too_large"
  );
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
