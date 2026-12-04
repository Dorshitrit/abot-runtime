import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import { invokeStructuredModelStep, StructuredModelInvalidOutputError } from "../../model/invoke-structured-step.js";
import { createContextAdmissionError, resolveRequestBudgetInputTokens } from "../request-context-budget.js";
import { CONTEXT_COMPACTION_MODEL_STEP, type SemanticCompactionCandidate } from "./contracts.js";
import { assertCheckpointRepairCurrent, repairMeasuredCheckpointCapacity, type CheckpointCapacityAssessment } from "./checkpoint-capacity-repair.js";
import type { SemanticCompactionSourceSlice } from "./chunking.js";
import type { SemanticCompactionGenerationParams } from "./generation-contracts.js";
import { measureSemanticCheckpoint, validateSemanticCompactionOutput, type MeasuredCheckpointRejection } from "./output-validation.js";
import type { parseSemanticCompactionOutput } from "./parser.js";
import type { SemanticCompactionRepairValidation } from "./repair-headroom.js";
import type { prepareReplacementCompactionBudget } from "./replacement-budget.js";

type CheckpointContent = Pick<SemanticCompactionCandidate, "continuation" | "sourceDigests">;
type CheckpointBudget = ReturnType<typeof prepareReplacementCompactionBudget>;

/** Preserve the current structurally valid checkpoint when its actual consuming limits reject it. */
export async function invokeSemanticCompactionFold(
  params: SemanticCompactionGenerationParams,
  prepared: Readonly<{ messages: ChatMessage[]; format: ModelGatewayJsonSchemaFormat; checkpointBudget: CheckpointBudget }>,
  validation: SemanticCompactionRepairValidation,
  parseOutput?: typeof parseSemanticCompactionOutput,
  coveredSlice?: SemanticCompactionSourceSlice,
): Promise<CheckpointContent> {
  const budget = prepared.checkpointBudget;
  let lastRejection: MeasuredCheckpointRejection | undefined;
  try {
    return await invokeStructuredModelStep({
      request: params.request,
      modelStep: CONTEXT_COMPACTION_MODEL_STEP,
      boundSteeringVersion: params.boundSteeringVersion,
      messages: prepared.messages,
      format: prepared.format,
      configuredInstructionPolicy: params.projectionRepair ? "omit" : undefined,
      timeoutReason: "context_compaction_timeout",
      invalidOutputReason: "invalid_context_compaction_output",
      parse: (text, signal) => {
        lastRejection = undefined;
        return validateSemanticCompactionOutput(text, params, budget, validation, signal, parseOutput,
          rejection => { lastRejection = rejection; });
      },
    });
  } catch (error) {
    if (!lastRejection || !(error instanceof StructuredModelInvalidOutputError) ||
        error.modelStep !== CONTEXT_COMPACTION_MODEL_STEP || error.validationStage !== validation.stage ||
        error.issues.length !== 1 || error.issues[0]?.code !== "context_compaction_checkpoint_tokens_exceeded") throw error;
    const rejected = lastRejection;
    const baseline = [...rejected.measurements];
    const envelope = rejected.envelope;
    const failure = (assessment = envelope?.assessment) => envelope && assessment && !assessment.fits
      ? createContextAdmissionError("context_compaction_envelope_exceeds_available_input", envelope.consumer, assessment)
      : error;
    const measure = async (candidate: SemanticCompactionCandidate, signal: AbortSignal): Promise<CheckpointCapacityAssessment> => {
      const sizes = [];
      for (const [index, consumer] of budget.consumers.entries()) {
        assertCheckpointRepairCurrent(params, signal);
        const prior = baseline[index];
        const measurement = candidate === rejected.candidate && prior ? prior :
          await measureSemanticCheckpoint(params, candidate, consumer, signal);
        // A provider count and an estimate cannot prove a reduction against each other.
        if (prior && prior.estimated !== measurement.estimated) throw failure();
        baseline[index] ??= measurement;
        const { inputTokens } = measurement;
        const availableInputTokens = consumer.checkpointTokenAllowance;
        sizes.push({ consumer: consumer.consumer, scope: "checkpoint" as const,
          inputTokens, availableInputTokens, fits: inputTokens <= availableInputTokens });
      }
      if (!envelope) return { sizes, failure: () => error };
      assertCheckpointRepairCurrent(params, signal);
      const assessment = candidate === rejected.candidate ? envelope.assessment : await envelope.measure(candidate, signal);
      assertCheckpointRepairCurrent(params, signal);
      if ((assessment.budget.measuredInputTokens === undefined) !== (envelope.assessment.budget.measuredInputTokens === undefined) ||
          assessment.budget.availableInputTokens !== envelope.assessment.budget.availableInputTokens) throw failure();
      sizes.push({ consumer: envelope.consumer, scope: "complete_input" as const, inputTokens: resolveRequestBudgetInputTokens(assessment.budget),
        availableInputTokens: assessment.budget.availableInputTokens, fits: assessment.fits });
      return { sizes, failure: () => failure(assessment) };
    };
    const initial = await measure(rejected.candidate, params.request.abortSignal);
    return repairMeasuredCheckpointCapacity(params, rejected.candidate, initial, measure, coveredSlice);
  }
}
