import { projectProviderEstimateMessages } from "../../model/provider-estimate-messages.js";
import { countModelInputTokens } from "../../model/input-token-count.js";
import type { StructuredModelParseResult } from "../../model/invoke-structured-step.js";
import { traceDebug } from "../../observability/debug-logger.js";
import { estimateMessagesTokens } from "../token-estimator.js";
import { buildCheckpointMessage, type CheckpointProjectionOptions } from "./checkpoint-message.js";
import {
  CONTEXT_COMPACTION_MODEL_STEP,
  type SemanticCompactionCandidate,
} from "./contracts.js";
import type { CheckpointEnvelopeMeasurement, SemanticCompactionGenerationParams } from "./generation-contracts.js";
import { parseSemanticCompactionOutput } from "./parser.js";
import {
  buildSemanticCompactionTokenBudgetIssue,
  type SemanticCompactionRepairValidation,
} from "./repair-headroom.js";
import type { prepareReplacementCompactionBudget } from "./replacement-budget.js";

type CheckpointContent = Pick<
  SemanticCompactionCandidate,
  "continuation" | "sourceDigests"
>;
type CheckpointBudget = ReturnType<typeof prepareReplacementCompactionBudget>;
type CheckpointMeasurement = Readonly<{ inputTokens: number; estimated: boolean }>;
export type MeasuredCheckpointRejection = Readonly<{
  candidate: SemanticCompactionCandidate;
  envelope?: CheckpointEnvelopeMeasurement;
  /** Counts already obtained, in the same order as budget.consumers. */
  measurements: readonly CheckpointMeasurement[];
}>;

export async function measureSemanticCheckpoint(
  params: SemanticCompactionGenerationParams,
  candidate: SemanticCompactionCandidate,
  consumerBudget: CheckpointBudget["consumers"][number],
  abortSignal: AbortSignal,
  projection?: Pick<CheckpointProjectionOptions, "projectContinuation">,
) {
  const messages = [buildCheckpointMessage(candidate, projection)];
  const format = { type: "text" };
  const measured = await countModelInputTokens({
    request: params.request, abortSignal, invocation: consumerBudget.admission.invocation,
    modelStep: consumerBudget.consumer, messages, format,
  });
  abortSignal.throwIfAborted();
  if (measured !== undefined) return { inputTokens: measured, estimated: false };
  const { invocation, budget } = consumerBudget.admission;
  const localProvider = invocation.profile.provider === "llamacpp" || invocation.profile.provider === "ollama";
  const estimatedMessages = localProvider ? projectProviderEstimateMessages({
    messages, format, modelStep: consumerBudget.consumer, modelPolicy: params.request.modelPolicy,
  }, invocation) : messages;
  return { inputTokens: estimateMessagesTokens(estimatedMessages, budget.tokenEstimation), estimated: true };
}

/** Parse source identities first, then measure exactly the projected checkpoint. */
export async function validateSemanticCompactionOutput(
  text: string,
  params: SemanticCompactionGenerationParams,
  budget: CheckpointBudget,
  validation: SemanticCompactionRepairValidation,
  abortSignal: AbortSignal = params.request.abortSignal,
  recordRejection?: (rejection: MeasuredCheckpointRejection) => void,
): Promise<StructuredModelParseResult<CheckpointContent>> {
  abortSignal.throwIfAborted();
  const parsed = parseSemanticCompactionOutput(
    text, budget.outputSources, budget.retained.length, params.binding.allowedConsumers,
  );
  if (!parsed.ok)
    return reject(parsed.issueCode, validation.message, params, validation);
  const sourceDigests = budget.retained.length
    ? Object.freeze([...budget.retained, ...parsed.sourceDigests])
    : parsed.sourceDigests;
  const candidate: SemanticCompactionCandidate = Object.freeze({
    kind: "runtime_semantic_compaction_checkpoint_v2",
    scopeId: params.scopeId,
    ...params.binding,
    sourceRevision: params.sourceRevision,
    sourceDigests,
    continuation: parsed.continuation,
  });
  const observed: CheckpointMeasurement[] | undefined = recordRejection ? [] : undefined;
  let envelope: CheckpointEnvelopeMeasurement | undefined;
  for (const consumerBudget of budget.consumers) {
    const measurement = await measureSemanticCheckpoint(params, candidate, consumerBudget, abortSignal);
    observed?.push(measurement);
    const { inputTokens, estimated } = measurement;
    const check = consumerBudget.consumer === budget.consumer ? budget.checkConsumerCapacity : undefined;
    const checked = await check?.(candidate, {
      inputTokens, targetTokens: budget.checkpointTokenAllowance, estimated,
    }, abortSignal);
    if (typeof checked === "object") envelope = checked;
    const consumerIssue = typeof checked === "string" ? checked : checked?.issue;
    abortSignal.throwIfAborted();
    const allowance = consumerIssue ? budget.checkpointTokenAllowance : consumerBudget.checkpointTokenAllowance;
    const fitsCheckpointTokenBudget = !consumerIssue && inputTokens <= allowance;
    traceDebug("runtime.context.compaction", "checkpoint.budget", {
      requestId: params.request.requestId,
      scopeId: params.scopeId,
      sourceRevision: params.sourceRevision,
      consumer: consumerBudget.consumer,
      profileId: consumerBudget.admission.invocation.profile.id,
      contextWindowTokens: consumerBudget.admission.budget.contextWindowTokens,
      checkpointTokenAllowance: allowance,
      checkpointInputTokens: inputTokens,
      measurement: estimated ? "estimated" : "actual",
      accepted: fitsCheckpointTokenBudget,
    });
    if (!fitsCheckpointTokenBudget) {
      // A legacy feedback-only check supplies no authoritative measure for targeted recovery.
      if (typeof checked !== "string" && observed) recordRejection?.({ candidate, measurements: observed, envelope });
      return reject(
        "context_compaction_checkpoint_tokens_exceeded",
        consumerIssue ?? buildSemanticCompactionTokenBudgetIssue(inputTokens, allowance),
        params,
        validation,
        !!consumerIssue,
      );
    }
  }
  return Object.freeze({
    ok: true as const,
    decision: Object.freeze({
      continuation: parsed.continuation,
      sourceDigests,
    }),
  });
}

function reject(
  issueCode: string,
  message: string,
  params: SemanticCompactionGenerationParams,
  validation: SemanticCompactionRepairValidation,
  finalRepairOnly = false,
): StructuredModelParseResult<CheckpointContent> {
  traceDebug("runtime.context.compaction", "model.rejected", {
    requestId: params.request.requestId,
    modelStep: CONTEXT_COMPACTION_MODEL_STEP,
    scopeId: params.scopeId,
    sourceRevision: params.sourceRevision,
    issueCode,
  });
  return Object.freeze({
    ok: false as const,
    ...(finalRepairOnly ? { finalRepairOnly: true as const } : {}),
    stage: validation.stage,
    issues: Object.freeze([
      Object.freeze({ code: issueCode, path: validation.path, message }),
    ]),
  });
}
