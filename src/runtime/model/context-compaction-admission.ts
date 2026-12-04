import {
  assertCompactionStagePlan,
  assertPreparationStageBinding,
} from "./context-compaction-stage-plan.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import {
  createContextAdmissionError,
  resolveRequestBudgetInputTokens,
  type RequestMessagesBudgetAssessment,
} from "../context/request-context-budget.js";
import type {
  ContextCompactionProjectionRepair,
  ModelStepCompactionStage,
  ModelStepContextCompactionController,
  ModelStepContextCompactionPreparation,
} from "./context-compaction-contracts.js";
import {
  ContextCompactionDiagnostics,
  compactionIssueCode,
  compactionMeasurement,
  type ContextCompactionIdentity,
} from "./context-compaction-diagnostics.js";
import { isCompactionSteeringSuperseded } from "./model-step-steering.js";
import { ModelStepTimeoutError } from "../steps/model-step-timeout.js";
import { awaitModelStepWork } from "./model-step-acceptance.js";
import { assessCompactionConsumer, createCheckpointBudgetMeasurement } from "./context-compaction-budget-measurement.js";
import {
  prepareProjectionRepair,
  resolveProjectionRepairReason,
} from "./context-compaction-projection-repair.js";

type CompactionEnvelope = Readonly<{
  messages: readonly ChatMessage[];
  assessment: RequestMessagesBudgetAssessment;
}>;

type RetainedStage = Readonly<{
  compactionScope: ModelStepCompactionStage["compactionScope"];
  preparation: ModelStepContextCompactionPreparation;
}>;

/** Soft pressure is a planning hint for optional context owners. Ordinary model calls use the hard budget. */
export function requiresContextCompaction(
  eligible: boolean,
  assessment: RequestMessagesBudgetAssessment,
): boolean {
  if (!eligible) return false;
  if (!assessment.fits) return true;
  return (
    resolveRequestBudgetInputTokens(assessment.budget) >=
    assessment.budget.compactionTriggerInputTokens
  );
}

export function hasReducedProjection(
  candidate: RequestMessagesBudgetAssessment,
  previous: RequestMessagesBudgetAssessment,
): boolean {
  return (
    compactionMeasurement(candidate).source === compactionMeasurement(previous).source &&
    resolveRequestBudgetInputTokens(candidate.budget) <
    resolveRequestBudgetInputTokens(previous.budget)
  );
}

export function isCompactedEnvelopeAdmissible(
  candidate: RequestMessagesBudgetAssessment,
  original: RequestMessagesBudgetAssessment,
  targetInputTokens?: number,
): boolean {
  if (!fitsCompactionTarget(candidate, targetInputTokens)) return false;
  if (!candidate.fits) return false;
  return hasReducedProjection(candidate, original);
}

function fitsCompactionTarget(assessment: RequestMessagesBudgetAssessment, target: number | undefined): boolean {
  if (target === undefined) return true;
  return resolveRequestBudgetInputTokens(assessment.budget) <= target;
}

function canAdmitReusedCompactedContext(
  assessment: RequestMessagesBudgetAssessment,
  controller: ModelStepContextCompactionController | undefined,
  messages: readonly ChatMessage[],
): boolean {
  if (!assessment.fits) return false;
  return controller?.hasExhaustedVerifiedCompactionSources?.(messages) === true;
}

// A local owner can offer progressively smaller presentations before semantic work begins.
const MAX_OPTIONAL_PROJECTION_PASSES = 3;

/** The model boundary owns budget decisions; stages own source selection only. */
export async function admitCompactedContext(
  params: CompactionEnvelope &
    Readonly<{
      controller: ModelStepContextCompactionController | undefined;
      assess(
        messages: readonly ChatMessage[],
        signal?: AbortSignal,
      ): Promise<RequestMessagesBudgetAssessment>;
      assertCurrent(): void;
      assertNotAborted(): void;
      abortSignal: AbortSignal;
      identity: ContextCompactionIdentity;
      onEvent?: (name: string, extra?: Record<string, unknown>) => void;
      triggerReason?: "user_command";
      providerOverflowRepair?: ContextCompactionProjectionRepair;
    }>,
): Promise<CompactionEnvelope> {
  params.assertCurrent();
  const stages = [...(params.controller?.getStages() ?? [])];
  assertCompactionStagePlan(stages);
  const diagnostics = new ContextCompactionDiagnostics(
    params.identity,
    params.assessment,
    stages[0]?.compactionScope,
    params.onEvent,
    params.providerOverflowRepair?.reason ?? params.triggerReason,
  );
  let current: CompactionEnvelope = params;
  const retained: RetainedStage[] = [];
  const committedScopes: string[] = [];
  let commitInProgress: ModelStepCompactionStage["compactionScope"] | undefined;
  let activeStage: ModelStepCompactionStage | undefined;
  let lastCandidate: RequestMessagesBudgetAssessment | undefined;
  let onlyEmptyActiveSource = false;

  try {
    params.assertCurrent();
    const recoveryTarget = params.providerOverflowRepair?.targetInputTokens;
    for (let pass = 0; pass < MAX_OPTIONAL_PROJECTION_PASSES; pass++) {
      if (current.assessment.fits && fitsCompactionTarget(current.assessment, recoveryTarget)) break;
      const messages = params.controller?.projectForCompaction?.(current.messages);
      params.assertCurrent();
      if (!messages || messages === current.messages) break;
      const assessment = await params.assess(messages);
      params.assertCurrent();
      if (!hasReducedProjection(assessment, current.assessment)) break;
      current = { messages, assessment };
    }
    if (isCompactedEnvelopeAdmissible(current.assessment, params.assessment, recoveryTarget)) {
      diagnostics.trace("admitted", {
        outcome: "admitted",
        reason: "optional_context_removed_within_budget",
        committedScopes,
        ...compactionMeasurement(current.assessment),
        afterInputTokens: resolveRequestBudgetInputTokens(
          current.assessment.budget,
        ),
      });
      return current;
    }
    if (
      !params.providerOverflowRepair && canAdmitReusedCompactedContext(
        current.assessment,
        params.controller,
        current.messages,
      )
    ) {
      params.assertCurrent();
      diagnostics.trace("admitted", {
        outcome: "admitted",
        reason: "verified_compacted_evidence_within_budget",
        committedScopes,
        ...compactionMeasurement(current.assessment),
        afterInputTokens: resolveRequestBudgetInputTokens(
          current.assessment.budget,
        ),
      });
      return current;
    }
    params.assertCurrent();
    diagnostics.start();
    if (!params.controller)
      throw createContextAdmissionError("request_context_compaction_required", params.identity.modelStep, current.assessment);

    for (const [stageIndex, stage] of stages.entries()) {
      activeStage = stage;
      params.assertNotAborted();
      const onProgress = diagnostics.observePreparation(stage, 1);
      const stageInput = current.assessment;
      const measureCheckpointBudget = createCheckpointBudgetMeasurement(
        params.assess, params.assertNotAborted, diagnostics,
        stage.nextStepReserveTokens, params.providerOverflowRepair?.targetInputTokens,
      );
      const assessConsumerInput = stageIndex === stages.length - 1
        ? assessCompactionConsumer(params.assess, params.providerOverflowRepair?.targetInputTokens)
        : undefined;
      const prepare = () => stage.prepare(current.messages, {
        onProgress,
        ...(measureCheckpointBudget ? { measureCheckpointBudget } : {}),
        ...(assessConsumerInput ? { assessConsumerInput } : {}),
        async canRetainProjection(messages) {
          params.assertNotAborted();
          const candidate = await params.assess(messages);
          params.assertNotAborted();
          return isCompactedEnvelopeAdmissible(
            candidate, stageInput, params.providerOverflowRepair?.targetInputTokens,
          );
        },
        async canAdmitProjection(messages) {
          params.assertNotAborted();
          const candidate = await params.assess(messages);
          params.assertNotAborted();
          const recoveryTarget = params.providerOverflowRepair?.targetInputTokens;
          return isCompactedEnvelopeAdmissible(candidate, params.assessment, recoveryTarget);
        },
        ...(params.providerOverflowRepair ? {
          projectionRepair: params.providerOverflowRepair,
          recompactFromSources: true as const,
          abortSignal: params.abortSignal,
        } : {}),
      });
      const outcome = params.providerOverflowRepair
        ? await awaitModelStepWork(prepare, params.abortSignal)
        : await prepare();
      params.assertNotAborted();
      const stageMetadata = {
        stageIndex,
        compactionScope: stage.compactionScope,
        scopeId: stage.scopeId,
        currentInputTokens: resolveRequestBudgetInputTokens(
          current.assessment.budget,
        ),
        ...compactionMeasurement(current.assessment),
      };
      if (outcome.kind === "unavailable") {
        onlyEmptyActiveSource = isEmptyActiveOnlyPlan(
          stages,
          stage,
          outcome.reason,
        );
        diagnostics.trace("stage", {
          ...stageMetadata,
          outcome: "unavailable",
          reason: outcome.reason,
        });
        continue;
      }
      let prepared = outcome.preparation;
      assertPreparationStageBinding(stage, prepared);
      params.assertNotAborted();
      onProgress({ step: "checking" });
      let candidate = await params.assess(prepared.messages);
      lastCandidate = candidate;
      params.assertNotAborted();
      let candidateMetadata = {
        ...stageMetadata,
        ...compactionMeasurement(candidate),
        candidateInputTokens: resolveRequestBudgetInputTokens(candidate.budget),
        sourceRevision: prepared.sourceRevision,
        coveredSourceCount: prepared.coveredSourceCount,
      };
      const repairReason = resolveProjectionRepairReason({
        providerOverflowRecovery: params.providerOverflowRepair !== undefined,
        stage,
        projectionReduced: hasReducedProjection(candidate, current.assessment),
        candidateFits: candidate.fits,
        isFinalStage: stageIndex === stages.length - 1,
      });
      if (repairReason) {
        diagnostics.trace("stage", {
          ...candidateMetadata,
          outcome: repairReason === "projection_not_reduced"
            ? "discarded_not_reduced"
            : "discarded_over_budget",
        });
        const repaired = await prepareProjectionRepair({
          stage,
          reason: repairReason,
          messages: current.messages,
          current: current.assessment,
          rejected: candidate,
          preparation: prepared,
          diagnostics,
          assertNotAborted: params.assertNotAborted,
          assess: params.assess,
          measureCheckpointBudget,
          assessConsumerInput,
        });
        if (!repaired) continue;
        prepared = repaired.preparation;
        candidate = repaired.assessment;
        lastCandidate = candidate;
        candidateMetadata = {
          ...stageMetadata,
          ...compactionMeasurement(candidate),
          candidateInputTokens: resolveRequestBudgetInputTokens(candidate.budget),
          sourceRevision: prepared.sourceRevision,
          coveredSourceCount: prepared.coveredSourceCount,
        };
      }
      if (!hasReducedProjection(candidate, current.assessment)) {
        diagnostics.trace("stage", {
          ...candidateMetadata,
          outcome: "discarded_not_reduced",
          projectionRepair: true,
        });
        continue;
      }
      current = { messages: prepared.messages, assessment: candidate };
      retained.push({
        compactionScope: stage.compactionScope,
        preparation: prepared,
      });
      diagnostics.trace("stage", { ...candidateMetadata, outcome: "retained" });
      if (
        isCompactedEnvelopeAdmissible(
          current.assessment,
          params.assessment,
          params.providerOverflowRepair?.targetInputTokens,
        )
      )
        break;
    }

    if (
      !isCompactedEnvelopeAdmissible(
        current.assessment,
        params.assessment,
        params.providerOverflowRepair?.targetInputTokens,
      )
    ) {
      diagnostics.trace("exhausted", {
        outcome: "exhausted",
        afterInputTokens: resolveRequestBudgetInputTokens(
          current.assessment.budget,
        ),
        reason: resolveCompactionExhaustionReason(
          current.assessment,
          params.assessment,
        ),
      });
      const reason = onlyEmptyActiveSource ? "context_compaction_sources_empty" : "context_compaction_projection_not_reduced";
      throw createContextAdmissionError(reason, params.identity.modelStep, current.assessment,
        params.providerOverflowRepair?.reason === "provider_context_overflow");
    }

    for (const entry of retained) {
      params.assertNotAborted();
      commitInProgress = entry.compactionScope;
      diagnostics.trace("commit", {
        outcome: "started",
        compactionScope: entry.compactionScope,
        scopeId: entry.preparation.scopeId,
        committedScopes: [...committedScopes],
      });
      // The active store commits synchronously; observe the preparation contract's
      // optional promise as well so rejection cannot escape finalization.
      await entry.preparation.commit();
      committedScopes.push(entry.compactionScope);
      commitInProgress = undefined;
      diagnostics.trace("commit", {
        outcome: "committed",
        compactionScope: entry.compactionScope,
        scopeId: entry.preparation.scopeId,
        committedScopes: [...committedScopes],
      });
      params.assertNotAborted();
    }
    params.assertNotAborted();
    diagnostics.trace("admitted", {
      outcome: "admitted",
      committedScopes,
      ...compactionMeasurement(current.assessment),
      afterInputTokens: resolveRequestBudgetInputTokens(
        current.assessment.budget,
      ),
    });
    diagnostics.complete(current.assessment, retained[0]!);
    params.assertNotAborted();
    return current;
  } catch (error: unknown) {
    const primary = params.abortSignal.aborted
      ? params.abortSignal.reason
      : error;
    diagnostics.fail(
      primary,
      resolveCompactionFailureReason(primary, params.abortSignal),
      {
        outcome: isCompactionSteeringSuperseded(primary)
          ? "superseded"
          : "failed",
        activeScope: activeStage?.compactionScope,
        activeScopeId: activeStage?.scopeId,
        committedScopes,
        commitInProgress,
        historyPersistenceOutcome:
          commitInProgress === "session_history"
            ? "unconfirmed"
            : "not_pending",
        afterInputTokens: resolveRequestBudgetInputTokens(
          current.assessment.budget,
        ),
        ...(lastCandidate
          ? {
              candidateInputTokens: resolveRequestBudgetInputTokens(
                lastCandidate.budget,
              ),
            }
          : {}),
        ...(primary === error
          ? {}
          : { secondaryIssueCode: compactionIssueCode(error) }),
      },
    );
    if (isCompactionSteeringSuperseded(primary)) params.assertCurrent();
    throw primary;
  }
}

function isEmptyActiveOnlyPlan(
  stages: readonly ModelStepCompactionStage[],
  stage: ModelStepCompactionStage,
  reason: string,
): boolean {
  if (stages.length !== 1) return false;
  if (stage.compactionScope !== "active_request") return false;
  return reason === "no_eligible_sources";
}

function resolveCompactionExhaustionReason(
  current: RequestMessagesBudgetAssessment,
  original: RequestMessagesBudgetAssessment,
): string {
  if (!current.fits) return "envelope_exceeds_available_input";
  if (!hasReducedProjection(current, original)) return "projection_not_reduced";
  return "recovery_target_not_met";
}

function resolveCompactionFailureReason(
  error: unknown,
  signal: AbortSignal,
): string {
  if (signal.aborted) return "request_aborted";
  if (isCompactionSteeringSuperseded(error)) return "steering_superseded";
  if (isCompactionModelStepTimeout(error)) return "context_compaction_timeout";
  if (compactionIssueCode(error) === "request_context_compaction_required")
    return "context_compaction_controller_unavailable";
  return "semantic_checkpoint_rejected";
}

function isCompactionModelStepTimeout(
  error: unknown,
): error is ModelStepTimeoutError {
  if (!(error instanceof ModelStepTimeoutError)) return false;
  return error.modelStep === "context.compact";
}
