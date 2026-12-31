import type {
  ChatMessage,
  ModelGatewayJsonSchemaFormat,
  ModelStructuredOutputRepair,
} from "../../model-gateway/types.js";
import type { ModelStep } from "../../shared/model-steps.js";
import type { ConfiguredStepInstructionPolicy } from "../config/runner/step-instructions.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { BoundRequestModelInvocationContext } from "../request/contracts.js";
import { resolveRequestModelStepInvoker } from "./invoke-step.js";
import type { ModelStepContextCompactionController, ModelStepOptionalContextProjection } from "./model-step-port.js";
import { createOutputRetryClaim, resolveOutputIncompleteError } from "./provider-completion.js";
import { resolveStructuredOutputRepair } from "./structured-output-repair.js";
import type { StreamRepetitionPolicy } from "./stream-array-repetition.js";
import {
  STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS,
  buildModelRepairAttemptMessages,
  buildStructuredModelRepairHint,
} from "./repair-prompts.js";

export type StructuredModelValidationIssue = Readonly<{
  code: string;
  path: string;
  message: string;
}>;

export type StructuredModelParseResult<T> =
  | Readonly<{ ok: true; decision: T }>
  | Readonly<{
      ok: false;
      /** A failed correction for this validation ends this invocation. */
      finalRepairOnly?: true;
      /** Passive, parser-projected data for the next correction only. */
      repairReference?: string;
      stage: string;
      issues: readonly StructuredModelValidationIssue[];
    }>;

/**
 * What the owning step offers for one repair attempt after an output that
 * violated its schema, most complete first. The format
 * itself is not replaced, so a provider that already enforces it sends the
 * same request as before; a provider that cannot enforce it sends the first
 * offer it can. `kind` names the derivation for traces.
 */
export type StructuredModelRepairFormat = Readonly<{
  kind: string;
  subsets: readonly Record<string, unknown>[];
}>;

/** Distinguishes repairable model output from provider/runtime failures. */
export class StructuredModelInvalidOutputError extends Error {
  readonly modelStep: ModelStep;
  readonly validationStage: string;
  readonly issues: readonly StructuredModelValidationIssue[];
  readonly repairAttempts: number;
  readonly repeatedInvalidOutput: boolean;

  constructor(
    reason: string,
    modelStep: ModelStep,
    details: Readonly<{
      validationStage: string;
      issues: readonly StructuredModelValidationIssue[];
      repairAttempts: number;
      repeatedInvalidOutput: boolean;
    }>,
  ) {
    super(reason);
    this.name = "StructuredModelInvalidOutputError";
    this.modelStep = modelStep;
    this.validationStage = details.validationStage;
    this.issues = Object.freeze([...details.issues]);
    this.repairAttempts = details.repairAttempts;
    this.repeatedInvalidOutput = details.repeatedInvalidOutput;
  }
}

export async function invokeStructuredModelStep<T>(params: {
  request: BoundRequestModelInvocationContext;
  modelStep: ModelStep;
  format: ModelGatewayJsonSchemaFormat;
  streamRepetition?: StreamRepetitionPolicy;
  reasoningRetryInstruction?: string;
  messages: ChatMessage[];
  promptCacheBoundaryBeforeMessage?: ChatMessage;
  createInvocationTailMessages?: () => readonly ChatMessage[];
  timeoutReason: string;
  boundSteeringVersion?: number;
  invalidOutputReason: string;
  contextRetention?: "exact";
  configuredInstructionPolicy?: ConfiguredStepInstructionPolicy;
  optionalContextProjection?: ModelStepOptionalContextProjection;
  /** All evidence turns of one controls assignment share its single timeout retry. */
  takeControlsTimeoutRetry?: () => boolean;
  takeOutputRetry?: () => boolean;
  contextCompaction?: ModelStepContextCompactionController;
  /** The owner may withdraw an option between retries. Re-admit its instructions
   * and schema together without resetting the attempt or timeout budgets. */
  refreshRepairInput?: () => Promise<Readonly<{
    format: ModelGatewayJsonSchemaFormat;
    messages: ChatMessage[];
  }> | undefined>;
  /** Called only after an output that violated the schema; the next attempt alone uses the result. */
  resolveRepairFormat?: (
    rejectedOutput: string,
    format: ModelGatewayJsonSchemaFormat,
  ) => StructuredModelRepairFormat | undefined;
  parse: (
    text: string,
    abortSignal: AbortSignal,
    repair?: ModelStructuredOutputRepair,
  ) => StructuredModelParseResult<T> | Promise<StructuredModelParseResult<T>>;
}): Promise<T> {
  const modelStepInvoker = resolveRequestModelStepInvoker(params.request);
  let controlsTimeoutRetryAvailable = params.modelStep === "capability.controls";
  const takeTimeoutRetry = () => {
    const available = controlsTimeoutRetryAvailable;
    controlsTimeoutRetryAvailable = false;
    return available && (params.takeControlsTimeoutRetry?.() ?? true);
  };
  const takeOutputRetry = params.takeOutputRetry ?? createOutputRetryClaim();
  let baseInput: Pick<typeof params, "messages" | "format"> = params;
  let messages = baseInput.messages;
  let previousRejectedOutput: string | undefined;
  let structuredOutputRepair: ModelStructuredOutputRepair | undefined;
  let attemptFormat = params.format;
  let attemptCompaction = params.contextCompaction;
  const variant = params.contextCompaction?.optionalReference?.variant;
  let repairLimit = STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS;

  for (
    let repairAttempt = 0;
    repairAttempt <= repairLimit;
    repairAttempt += 1
  ) {
    const finalAttempt = repairAttempt === repairLimit;
    const attempt = await modelStepInvoker.invoke<StructuredModelAttempt<T>>({
      modelStep: params.modelStep,
      messages,
      ...(params.createInvocationTailMessages
        ? { createInvocationTailMessages: params.createInvocationTailMessages } : {}),
      ...(params.promptCacheBoundaryBeforeMessage
        ? { promptCacheBoundaryBeforeMessage: params.promptCacheBoundaryBeforeMessage } : {}),
      timeoutReason: params.timeoutReason,
      boundSteeringVersion: params.boundSteeringVersion,
      format: attemptFormat,
      ...(params.streamRepetition ? { streamRepetition: params.streamRepetition } : {}),
      ...(params.reasoningRetryInstruction ? { reasoningRetryInstruction: params.reasoningRetryInstruction } : {}),
      takeOutputRetry,
      ...(controlsTimeoutRetryAvailable ? { takeTimeoutRetry } : {}),
      ...(structuredOutputRepair ? { structuredOutputRepair } : {}),
      contextRetention: params.contextRetention,
      configuredInstructionPolicy: params.configuredInstructionPolicy,
      ...(params.optionalContextProjection
        ? { optionalContextProjection: params.optionalContextProjection }
        : {}),
      ...(attemptCompaction
        ? { contextCompaction: attemptCompaction }
        : {}),
      async accept(text, outputDiagnostics, abortSignal) {
        const incompleteError = resolveOutputIncompleteError(
          outputDiagnostics,
          params.modelStep,
          repairAttempt,
        );
        if (incompleteError) {
          params.request.abortSignal.throwIfAborted();
          traceDebug("runtime.model", "step.output_incomplete", {
            requestId: params.request.requestId,
            modelStep: params.modelStep,
            issueCode: incompleteError.code,
            validationStage: incompleteError.stage,
            ...outputDiagnostics,
          });
          throw incompleteError;
        }
        const parsed = await params.parse(text, abortSignal, structuredOutputRepair);
        abortSignal.throwIfAborted();
        if (parsed.ok) {
          return Object.freeze({ ok: true as const, value: parsed.decision });
        }
        const repeatedInvalidOutput = previousRejectedOutput === text;
        if (parsed.finalRepairOnly) repairLimit = Math.min(repairLimit, repairAttempt + 1);
        const diagnostic = {
          requestId: params.request.requestId,
          modelStep: params.modelStep,
          validationStage: parsed.stage,
          issues: projectIssues(parsed.issues),
          issueCount: parsed.issues.length,
          outputKind: classifyStructuredOutput(text),
          repairAttempt,
          maxRepairAttempts: repairLimit,
          repeatedInvalidOutput,
          ...outputDiagnostics,
        };
        traceDebug("runtime.model", "step.invalid_output", diagnostic);
        const error = new StructuredModelInvalidOutputError(
          params.invalidOutputReason,
          params.modelStep,
          {
            validationStage: parsed.stage,
            issues: parsed.issues,
            repairAttempts: repairAttempt,
            repeatedInvalidOutput,
          },
        );
        if (finalAttempt) {
          params.request.abortSignal.throwIfAborted();
          traceDebug("runtime.model", "step.repair.exhausted", diagnostic);
          throw error;
        }
        return Object.freeze({
          ok: false as const,
          error,
          repairReference: parsed.repairReference,
          rejectedOutput: text,
        });
      },
    });

    if (attempt.ok) {
      if (repairAttempt > 0) {
        traceDebug("runtime.model", "step.repair.succeeded", {
          requestId: params.request.requestId,
          modelStep: params.modelStep,
          repairAttempts: repairAttempt,
          maxRepairAttempts: repairLimit,
          sameRoleCall: true,
        });
      }
      return attempt.value;
    }

    // Classify the rejected output against its actual offer. A fresh admission can
    // add or drop the reference, so each candidate needs its own repair subsets.
    const deliveredVariant = variant?.wasDelivered() ? variant : undefined;
    const checkpoint = params.contextCompaction?.checkpointVariant;
    const deliveredCheckpoint = checkpoint?.wasDelivered() ? checkpoint.format(!!deliveredVariant) : undefined;
    structuredOutputRepair = resolveStructuredOutputRepair(attempt.rejectedOutput, deliveredCheckpoint ?? deliveredVariant?.format ?? baseInput.format);
    if (params.refreshRepairInput) baseInput = (await params.refreshRepairInput()) ?? baseInput;
    const repair = structuredOutputRepair === "json_schema_violation" ? params.resolveRepairFormat : undefined;
    const baseRepair = repair?.(attempt.rejectedOutput, baseInput.format);
    const variantRepair = variant && repair?.(attempt.rejectedOutput, variant.format);
    const repairFormat = deliveredCheckpoint ? repair?.(attempt.rejectedOutput, deliveredCheckpoint)
      : deliveredVariant ? variantRepair : baseRepair;
    attemptFormat = baseRepair ? { ...baseInput.format, enforceableSubsets: baseRepair.subsets } : baseInput.format;
    attemptCompaction = withOptionalRepair(params.contextCompaction, variantRepair);
    if (checkpoint && repair && attemptCompaction) {
      const rejected = attempt.rejectedOutput;
      attemptCompaction = { ...attemptCompaction, checkpointVariant: { ...checkpoint, format(withReference, messages) {
        const format = checkpoint.format(withReference, messages);
        const subset = repair(rejected, format);
        return subset ? { ...format, enforceableSubsets: subset.subsets } : format;
      } } };
    }
    const repairHint = buildStructuredModelRepairHint({
      repairAttempt: repairAttempt + 1,
      stage: attempt.error.validationStage,
      issues: attempt.error.issues,
      repeatedInvalidOutput: attempt.error.repeatedInvalidOutput,
    });
    traceDebug("runtime.model", "step.repair.started", {
      requestId: params.request.requestId,
      modelStep: params.modelStep,
      repairAttempt: repairAttempt + 1,
      maxRepairAttempts: repairLimit,
      validationStage: attempt.error.validationStage,
      issues: projectIssues(attempt.error.issues),
      issueCount: attempt.error.issues.length,
      repairHintLength: repairHint.length,
      ...(structuredOutputRepair ? { structuredOutputRepair } : {}),
      ...(repairFormat ? { repairFormat: repairFormat.kind } : {}),
      repeatedInvalidOutput: attempt.error.repeatedInvalidOutput,
      sameRoleCall: true,
    });
    previousRejectedOutput = attempt.rejectedOutput;
    messages = buildModelRepairAttemptMessages(
      baseInput.messages, repairHint, params.promptCacheBoundaryBeforeMessage, attempt.repairReference,
    );
  }

  throw new Error("structured_model_repair_state_invalid");
}

function withOptionalRepair(
  controller: ModelStepContextCompactionController | undefined,
  repair: StructuredModelRepairFormat | undefined,
): ModelStepContextCompactionController | undefined {
  if (!repair || !controller?.optionalReference?.variant) return controller;
  const variant = controller.optionalReference.variant;
  const format = { ...variant.format, enforceableSubsets: repair.subsets };
  return { ...controller, optionalReference: { ...controller.optionalReference, variant: { ...variant, format } } };
}

type StructuredModelAttempt<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{
      ok: false;
      error: StructuredModelInvalidOutputError;
      repairReference?: string;
      rejectedOutput: string;
    }>;

function projectIssues(
  issues: readonly StructuredModelValidationIssue[],
): readonly Readonly<{ code: string; path: string }>[] {
  return issues.map(({ code, path }) => Object.freeze({ code, path }));
}

function classifyStructuredOutput(
  text: string,
): "empty" | "json_object" | "json_array" | "json_scalar" | "non_json" {
  const normalized = text.trim();
  if (!normalized) {
    return "empty";
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(normalized) as unknown;
  } catch {
    return "non_json";
  }
  if (Array.isArray(decoded)) {
    return "json_array";
  }
  if (decoded !== null && typeof decoded === "object") {
    return "json_object";
  }
  return "json_scalar";
}
