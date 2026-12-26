import { buildModelRepairAttemptMessages } from "./repair-prompts.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelStep } from "../../shared/model-steps.js";
import type { OutputStopReason } from "../../shared/completion-disposition.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { BoundRequestModelInvocationContext } from "../request/contracts.js";
import {
  resolveRequestModelStepInvoker,
  type ModelStepOutputDiagnostics,
} from "./invoke-step.js";
import { createOutputRetryClaim, isExplicitOutputLimit, resolveOutputIncompleteError } from "./provider-completion.js";
import { continueRawFinalAnswer } from "./raw-answer-continuation.js";
import type { ModelStepContextCompactionController, ModelStepOptionalContextProjection } from "./model-step-port.js";

export type RawModelValidationIssue = Readonly<{
  code: string;
  path: string;
  message: string;
}>;

export type RawModelValidationResult =
  | Readonly<{ ok: true; value: string }>
  | Readonly<{
      ok: false;
      stage: string;
      issues: readonly RawModelValidationIssue[];
      reason: string;
    }>;

export type RawModelRepairHintInput = Readonly<{
  repairAttempt: number;
  stage: string;
  issues: readonly RawModelValidationIssue[];
  repeatedInvalidOutput: boolean;
}>;

/** Carries only bounded validation metadata after raw-output repair is exhausted. */
export class RawModelValidationError extends Error {
  readonly stage: string;
  readonly issues: readonly RawModelValidationIssue[];
  readonly reason: string;

  constructor(
    params: Readonly<{
      stage: string;
      issues: readonly RawModelValidationIssue[];
      reason: string;
    }>,
  ) {
    super(params.reason);
    this.name = "RawModelValidationError";
    this.stage = params.stage;
    this.issues = Object.freeze(
      params.issues.map((issue) => Object.freeze({ ...issue })),
    );
    this.reason = params.reason;
  }
}

/** Invokes one runtime model step whose output contract is exact raw text. */
export async function invokeRawModelStep(params: {
  request: BoundRequestModelInvocationContext;
  modelStep: ModelStep;
  messages: ChatMessage[];
  timeoutReason: string;
  format?: "json" | Record<string, unknown>;
  contextCompaction?: ModelStepContextCompactionController;
}): Promise<string> {
  const modelStepInvoker = resolveRequestModelStepInvoker(params.request);
  return modelStepInvoker.invoke<string>({
    modelStep: params.modelStep,
    messages: params.messages,
    timeoutReason: params.timeoutReason,
    ...(params.format ? { format: params.format } : {}),
    ...(params.contextCompaction
      ? { contextCompaction: params.contextCompaction }
      : {}),
    accept(text, outputDiagnostics) {
      throwIfOutputIncomplete({
        requestId: params.request.requestId,
        modelStep: params.modelStep,
        abortSignal: params.request.abortSignal,
        outputDiagnostics,
      });
      return text;
    },
  });
}

type RepairableRawModelStepInput = {
  request: BoundRequestModelInvocationContext;
  modelStep: ModelStep;
  messages: ChatMessage[];
  timeoutReason: string;
  boundSteeringVersion?: number;
  format?: "json" | Record<string, unknown>;
  maxRepairAttempts: number;
  contextCompaction?: ModelStepContextCompactionController;
  optionalContextProjection?: ModelStepOptionalContextProjection;
  validate: (
    text: string,
    diagnostics: ModelStepOutputDiagnostics,
  ) => RawModelValidationResult;
  buildRepairHint: (input: RawModelRepairHintInput) => string;
};

type RawModelOutput = Readonly<{
  text: string;
  outputStopReason?: OutputStopReason;
}>;

export type RawFinalResponseInput = RepairableRawModelStepInput & {
  modelStep: "execution.response" | "supervisor.response";
  maxResponseChars: number;
};

type ValidatedRawOutput = Readonly<{
  text: string;
  cutoff?: Readonly<{ text: string; steeringVersion?: number }>;
}>;

/** Internal raw output, including file payloads, must always be complete. */
export async function invokeRepairableRawModelStep(params: RepairableRawModelStepInput): Promise<string> {
  const output = await invokeValidatedRawModelStep(params, false);
  return output.text;
}

/** A structured automation result can share the final answer step but must be complete. */
export async function invokeRawFinalResponse(params: RawFinalResponseInput): Promise<RawModelOutput> {
  const claim = createOutputRetryClaim();
  const answer = await invokeValidatedRawModelStep(params, params.format === undefined, claim);
  if (!answer.cutoff) return { text: answer.text };
  const continued = claim() ? await continueRawFinalAnswer(params, answer.cutoff) : undefined;
  return continued ?? { text: answer.text, outputStopReason: "max_output_tokens" };
}

async function invokeValidatedRawModelStep(
  params: RepairableRawModelStepInput,
  acceptLimitedAnswer: boolean,
  takeOutputRetry = createOutputRetryClaim(),
): Promise<ValidatedRawOutput> {
  const modelStepInvoker = resolveRequestModelStepInvoker(params.request);
  let messages = params.messages;
  let previousRejectedOutput: string | undefined;

  for (
    let repairAttempt = 0;
    repairAttempt <= params.maxRepairAttempts;
    repairAttempt += 1
  ) {
    const finalAttempt = repairAttempt === params.maxRepairAttempts;
    const attempt = await modelStepInvoker.invoke<RawModelAttempt>({
      modelStep: params.modelStep,
      takeOutputRetry: acceptLimitedAnswer
        ? (text) => !text.trim() && takeOutputRetry()
        : takeOutputRetry,
      messages,
      timeoutReason: params.timeoutReason,
      boundSteeringVersion: params.boundSteeringVersion,
      optionalContextProjection: params.optionalContextProjection,
      ...(params.format ? { format: params.format } : {}),
      ...(params.contextCompaction
        ? { contextCompaction: params.contextCompaction }
        : {}),
      accept(text, outputDiagnostics) {
        const completion = {
          requestId: params.request.requestId,
          modelStep: params.modelStep,
          abortSignal: params.request.abortSignal,
          outputDiagnostics,
        };
        const limitedAnswer = acceptLimitedAnswer && isExplicitOutputLimit(outputDiagnostics);
        if (!limitedAnswer) throwIfOutputIncomplete(completion);
        const validation = params.validate(text, outputDiagnostics);
        if (validation.ok) {
          return Object.freeze({
            ok: true as const,
            value: {
              text: validation.value,
              // Preserve exact whitespace at the join even if presentation normally trims it.
              ...(limitedAnswer ? { cutoff: { text, steeringVersion: outputDiagnostics.steeringVersion } } : {}),
            },
          });
        }
        if (limitedAnswer) throwIfOutputIncomplete(completion);
        const repeatedInvalidOutput = previousRejectedOutput === text;
        const diagnostic = {
          requestId: params.request.requestId,
          modelStep: params.modelStep,
          validationStage: validation.stage,
          issues: validation.issues.map(({ code, path }) => ({ code, path })),
          issueCount: validation.issues.length,
          repairAttempt,
          maxRepairAttempts: params.maxRepairAttempts,
          repeatedInvalidOutput,
          ...outputDiagnostics,
        };
        traceDebug("runtime.model", "step.invalid_output", diagnostic);
        if (finalAttempt) {
          params.request.abortSignal.throwIfAborted();
          traceDebug("runtime.model", "step.repair.exhausted", diagnostic);
          throw new RawModelValidationError({
            stage: validation.stage,
            issues: validation.issues,
            reason: validation.reason,
          });
        }
        return Object.freeze({
          ok: false as const,
          validation,
          rejectedOutput: text,
          repeatedInvalidOutput,
        });
      },
    });

    if (attempt.ok) {
      if (repairAttempt > 0) {
        traceDebug("runtime.model", "step.repair.succeeded", {
          requestId: params.request.requestId,
          modelStep: params.modelStep,
          repairAttempts: repairAttempt,
          maxRepairAttempts: params.maxRepairAttempts,
          sameRoleCall: true,
        });
      }
      return attempt.value;
    }

    const repairHint = params.buildRepairHint({
      repairAttempt: repairAttempt + 1,
      stage: attempt.validation.stage,
      issues: attempt.validation.issues,
      repeatedInvalidOutput: attempt.repeatedInvalidOutput,
    });
    traceDebug("runtime.model", "step.repair.started", {
      requestId: params.request.requestId,
      modelStep: params.modelStep,
      repairAttempt: repairAttempt + 1,
      maxRepairAttempts: params.maxRepairAttempts,
      validationStage: attempt.validation.stage,
      issues: attempt.validation.issues.map(({ code, path }) => ({
        code,
        path,
      })),
      issueCount: attempt.validation.issues.length,
      repairHintLength: repairHint.length,
      repeatedInvalidOutput: attempt.repeatedInvalidOutput,
      sameRoleCall: true,
    });
    previousRejectedOutput = attempt.rejectedOutput;
    messages = buildModelRepairAttemptMessages(params.messages, repairHint);
  }

  throw new Error("raw_model_repair_state_invalid");
}

type RawModelAttempt =
  | Readonly<{ ok: true; value: ValidatedRawOutput }>
  | Readonly<{
      ok: false;
      validation: Exclude<RawModelValidationResult, { ok: true }>;
      rejectedOutput: string;
      repeatedInvalidOutput: boolean;
    }>;

function throwIfOutputIncomplete(params: {
  requestId: string;
  modelStep: ModelStep;
  outputDiagnostics: ModelStepOutputDiagnostics;
  abortSignal: AbortSignal;
}): void {
  const error = resolveOutputIncompleteError(
    params.outputDiagnostics,
    params.modelStep,
  );
  if (!error) {
    return;
  }
  params.abortSignal.throwIfAborted();
  traceDebug("runtime.model", "step.output_incomplete", {
    requestId: params.requestId,
    modelStep: params.modelStep,
    issueCode: error.code,
    validationStage: error.stage,
    ...params.outputDiagnostics,
  });
  throw error;
}
