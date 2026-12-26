import type { ChatMessage } from "../../../model-gateway/types.js";
import {
  invokeStructuredModelStep,
  StructuredModelInvalidOutputError,
} from "../../model/invoke-structured-step.js";
import { emitRuntimeStatus } from "../../events/runtime-status.js";
import { classifyRuntimeErrorType } from "../../observability/error-type.js";
import { createPolicyModelStepCompactionController } from "../../context/super-compaction/routing.js";
import { buildCoreSkillReadContextMessages } from "../../context/core-skill-read-context.js";
import { superCompactionFailureOwner } from "../../context/super-compaction-failure-owner.js";
import type { RoleExecutor } from "../../orchestration/role-executors/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import type { RequestRoleExecutionHandoff } from "../../request/result.js";
import { createRoleCallReviewerVerdictReceipt } from "../../orchestration/role-calls/index.js";
import {
  REVIEWER_DECISION_MODEL_STEP,
  type ReviewerDecision,
  type ReviewerDecisionDiagnosticContext,
  type ReviewerFileWrites,
  type ReviewerReviewSnapshot,
} from "./contracts.js";
import {
  traceReviewerExecutionMapped,
  traceReviewerModelCompleted,
  traceReviewerModelFailed,
  traceReviewerModelStarted,
} from "./diagnostics.js";
import type { ReviewerContentBudget } from "./final-evidence.js";
import { reviewerContentTokenCount } from "./role-result-continuation.js";
import {
  assessReviewerDecisionInputBudget,
  buildReviewerDecisionInput,
  resolveReviewerDecisionContextBudget,
} from "./input.js";
import { parseReviewerDecisionOutput } from "./parser.js";
import { projectReviewerReviewSnapshot } from "./projection.js";
import { readReviewerFileWrites, reduceReviewerFileWrites } from "./file-writes.js";

export async function runReviewerDecision(
  request: RequestExecutionScope,
  options: Readonly<{
    call: Parameters<typeof buildReviewerDecisionInput>[1]["call"];
    snapshot: ReviewerReviewSnapshot;
    budget: NonNullable<
      Parameters<typeof buildReviewerDecisionInput>[1]["budget"]
    >;
    contentBudget: ReviewerContentBudget;
    fileWrites?: ReviewerFileWrites;
    skillGuidanceMessages?: readonly ChatMessage[];
  }>,
): Promise<ReviewerDecision> {
  const input = buildReviewerDecisionInput(request, options);
  const diagnostic: ReviewerDecisionDiagnosticContext = input.diagnostic;
  const startedAt = Date.now();

  traceReviewerModelStarted({
    diagnostic,
    messageCount: input.context.messages.length,
    messageCharacterCount: input.context.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    ),
  });

  try {
    const decision = await invokeStructuredModelStep({
      request,
      modelStep: input.modelStep,
      format: input.format,
      messages: input.context.messages,
      contextCompaction: createPolicyModelStepCompactionController(request, {
        consumer: REVIEWER_DECISION_MODEL_STEP,
        call: options.call,
        superFailureOwner: superCompactionFailureOwner(
          request.executionPolicy.authority,
          {
            requestId: request.requestId,
            callId: options.call.callId,
            parentCallId: options.call.parentCallId,
            contractId: "delegated.reviewer",
            invocationAttempt: options.call.activationCount,
            sourceRevision: options.snapshot.sourceRevision,
            modelStep: REVIEWER_DECISION_MODEL_STEP,
            phase: "compaction",
            scopeId: `role:reviewer:${options.call.callId}:continuation`,
          },
        ),
        sourceRevision: options.snapshot.sourceRevision,
        allowedConsumers: Object.freeze([REVIEWER_DECISION_MODEL_STEP]),
      }, request.executionPolicy.authority),
      timeoutReason: "reviewer_decision_timeout",
      invalidOutputReason: "invalid_reviewer_decision",
      parse: (text) =>
        parseReviewerDecisionOutput(text, {
          snapshot: input.snapshot,
          diagnostic,
        }),
    });
    traceReviewerModelCompleted({
      diagnostic,
      decision,
      durationMs: Date.now() - startedAt,
    });
    return decision;
  } catch (error: unknown) {
    traceReviewerModelFailed({
      diagnostic,
      durationMs: Date.now() - startedAt,
      errorType: classifyRuntimeErrorType(error),
      invalidStructuredOutput:
        error instanceof StructuredModelInvalidOutputError,
    });
    throw error;
  }
}

export const GENERIC_REVIEWER_EXECUTOR: RoleExecutor<
  RequestExecutionScope,
  RequestRoleExecutionHandoff
> = Object.freeze({
  roleId: "reviewer",
  async execute({ context, call, ledger, continuation }) {
    if (continuation) {
      throw new Error("reviewer_continuation_unsupported");
    }
    emitRuntimeStatus(context, {
      stage: "reviewer",
      phase: "reviewing",
      message: "Reviewing high-level completion...",
    });
    const budget = resolveReviewerDecisionContextBudget(context);
    const skillGuidanceMessages = buildCoreSkillReadContextMessages(ledger.current(), "delegate");
    const fixedContentBudget: ReviewerContentBudget = Object.freeze(
      {
        maxTokens: budget.contextWindowTokens,
        verifiedSourcesOnly: true,
        ...(budget.tokenEstimation
          ? { tokenEstimation: budget.tokenEstimation }
          : {}),
      },
    );
    const projectSnapshot = (
      contentBudget: ReviewerContentBudget,
      trace: boolean,
    ) =>
      projectReviewerReviewSnapshot({
        requestId: context.requestId,
        requestObjective: context.prompt,
        ledger,
        call,
        contentBudget,
        skillGuidanceMessages,
        ...(context.contextCompactionStore
          ? { contextCompactionStore: context.contextCompactionStore }
          : {}),
        trace,
      });
    // The base envelope includes whole verified digests; raw reference bodies compete for the remaining space.
    const baseSnapshot = projectSnapshot(fixedContentBudget, false);
    const fixedTokens = reviewerContentTokenCount(baseSnapshot.evidence, [], fixedContentBudget);
    let fileWrites = await readReviewerFileWrites(ledger.current(), baseSnapshot, context.toolResources?.readFileWrites);
    const assessBase = () => assessReviewerDecisionInputBudget(context, {
      call,
      snapshot: baseSnapshot,
      budget,
      fileWrites,
      skillGuidanceMessages,
    });
    let baseAssessment = assessBase();
    while (fileWrites && (!baseAssessment.fits ||
        baseAssessment.budget.estimatedInputTokens >= baseAssessment.budget.compactionTriggerInputTokens)) {
      fileWrites = reduceReviewerFileWrites(fileWrites);
      baseAssessment = assessBase();
    }
    const contentBudget = resolveReviewerContentBudget({
      context,
      call,
      budget,
      baseAssessment,
      fixedTokens,
      projectSnapshot,
      fileWrites,
      skillGuidanceMessages,
    });
    const snapshot = projectSnapshot(contentBudget, true);
    const decision = await runReviewerDecision(context, {
      call,
      snapshot,
      budget,
      contentBudget,
      fileWrites,
      skillGuidanceMessages,
    });
    const receipt = createRoleCallReviewerVerdictReceipt({
      reviewerCallId: call.callId,
      callerCallId: snapshot.callerCallId,
      reviewScopeId: decision.reviewScopeId,
      sourceRevision: snapshot.sourceRevision,
      verdict: decision.action,
      gaps: decision.gaps,
    });
    traceReviewerExecutionMapped({
      requestId: context.requestId,
      call,
      sourceRevision: snapshot.sourceRevision,
      decision,
      serializedLength: JSON.stringify(receipt).length,
    });
    return Object.freeze({
      kind: "terminal",
      outcome: "completed",
      summary: decision.summary,
      receipt,
    });
  },
});

function resolveReviewerContentBudget(
  params: Readonly<{
    context: RequestExecutionScope;
    call: Parameters<typeof buildReviewerDecisionInput>[1]["call"];
    budget: NonNullable<
      Parameters<typeof buildReviewerDecisionInput>[1]["budget"]
    >;
    baseAssessment: ReturnType<typeof assessReviewerDecisionInputBudget>;
    fixedTokens: number;
    fileWrites?: ReviewerFileWrites;
    skillGuidanceMessages?: readonly ChatMessage[];
    projectSnapshot: (
      budget: ReviewerContentBudget,
      trace: boolean,
    ) => ReviewerReviewSnapshot;
  }>,
): ReviewerContentBudget {
  const inputTokenCeiling = Math.min(
    params.baseAssessment.budget.availableInputTokens,
    params.baseAssessment.budget.compactionTriggerInputTokens - 1,
  );
  let reservedTokens = params.fixedTokens;
  let baseInputTokens = params.baseAssessment.budget.estimatedInputTokens;
  if (reservedTokens > 0 && !params.baseAssessment.fits) {
    // Fit whole digests to the available space and keep omissions visible to the Reviewer.
    const empty = params.projectSnapshot(createReviewerContentBudget(0, params.budget), false);
    const assessment = assessReviewerDecisionInputBudget(params.context, {
      call: params.call, budget: params.budget, skillGuidanceMessages: params.skillGuidanceMessages,
      fileWrites: params.fileWrites,
      snapshot: empty,
    });
    reservedTokens = 0;
    baseInputTokens = assessment.budget.estimatedInputTokens;
  }
  let low = reservedTokens;
  let high = reservedTokens + Math.max(0, inputTokenCeiling - baseInputTokens);
  let selectedMaxTokens = reservedTokens;

  while (low <= high) {
    const maxTokens = Math.floor((low + high) / 2);
    const candidateBudget = createReviewerContentBudget(
      maxTokens,
      params.budget,
    );
    const candidateSnapshot = params.projectSnapshot(candidateBudget, false);
    const assessment = assessReviewerDecisionInputBudget(params.context, {
      call: params.call,
      snapshot: candidateSnapshot,
      budget: params.budget,
      fileWrites: params.fileWrites,
      skillGuidanceMessages: params.skillGuidanceMessages,
    });
    if (
      assessment.fits &&
      assessment.budget.estimatedInputTokens <= inputTokenCeiling
    ) {
      selectedMaxTokens = maxTokens;
      low = maxTokens + 1;
    } else {
      high = maxTokens - 1;
    }
  }

  return createReviewerContentBudget(selectedMaxTokens, params.budget);
}

function createReviewerContentBudget(
  maxTokens: number,
  budget: NonNullable<
    Parameters<typeof buildReviewerDecisionInput>[1]["budget"]
  >,
): ReviewerContentBudget {
  return Object.freeze({
    maxTokens,
    ...(budget.tokenEstimation
      ? { tokenEstimation: budget.tokenEstimation }
      : {}),
  });
}
