import { resultTextCounts } from "../../orchestration/capability-adapters/result-content.js";
import { issueWorkerReportBinding, type WorkerReportBinding } from "../../orchestration/role-calls/worker-report-binding.js";
import { readSuperWorkerCompactionSidecar } from "../../context/super-worker-compaction-sidecar.js";
import { projectUnsharedWorkerObjective } from "../../context/super-dependency-observations.js";
import { projectRequestContext } from "../../context/request-context.js";
import { withoutWorkerAttachmentReferences } from "../../context/chat-attachment-reference.js";
import { createPolicyModelStepCompactionController } from "../../context/super-compaction/routing.js";
import { isRequestToolResultsMessageBoundToView } from "../../context/request-tool-results-message-binding.js";
import { isRequestToolResultsViewValidForCallScope } from "../../context/request-tool-results-scope.js";
import {
  buildRequestSourceMessage,
  projectRequestSource,
} from "../../context/request-source.js";
import {
  invokeRepairableRawModelStep,
  type RawModelValidationResult,
} from "../../model/invoke-raw-step.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import type { ModelStepOutputDiagnostics } from "../../model/invoke-step.js";
import { traceDebug } from "../../observability/debug-logger.js";
import { classifyRuntimeErrorType } from "../../observability/error-type.js";
import { buildWorkerExecutionReport } from "./execution-report.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import {
  isWorkerCapabilityAssignmentProvenanceValid,
  projectWorkerRequestSourceProjection,
  workerCapabilityContextCompactionScopeId,
  WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
} from "../../orchestration/worker-capabilities/index.js";
import {
  WORKER_RESULT_MODEL_STEP,
  type WorkerDecisionDiagnosticContext,
  type WorkerResultAuthorSource,
} from "./contracts.js";
import {
  buildWorkerResultInstructions,
  buildWorkerResultRepairHint,
} from "./prompt.js";
import { buildWorkerEvidenceAssessmentMessage, type WorkerEvidenceAssessmentReceipt } from "./evidence-assessment.js";

const WORKER_RESULT_MAX_REPAIR_ATTEMPTS = 1;

export async function runWorkerResultAuthor(
  request: RequestExecutionScope,
  options: Readonly<{
    diagnostic: WorkerDecisionDiagnosticContext;
    source: WorkerResultAuthorSource;
    evidenceAssessment?: WorkerEvidenceAssessmentReceipt;
    onWorkerReport?(binding: WorkerReportBinding): void;
  }>,
): Promise<string> {
  const diagnostic = {
    requestId: request.requestId,
    role: "worker",
    modelStep: WORKER_RESULT_MODEL_STEP,
    sourceDecisionPhase: options.evidenceAssessment
      ? "evidence_assessment"
      : options.diagnostic.decisionPhase,
    callId: options.diagnostic.callId,
    parentCallId: options.diagnostic.parentCallId,
    depth: options.diagnostic.depth,
    invocationAttempt: options.diagnostic.invocationAttempt,
  };
  const startedAt = Date.now();
  let modelStarted = false;
  try {
    validateSource(options.source, options.diagnostic, request.requestId);
    if (options.evidenceAssessment?.decision.requiresExecution) {
      throw new Error("worker_result_evidence_requires_execution");
    }
    if (options.evidenceAssessment && hasWorkerExecutionReportSource(options.source, options.evidenceAssessment)) {
      request.abortSignal.throwIfAborted();
      const report = buildWorkerExecutionReport(options.source, options.evidenceAssessment);
      traceDebug("runtime.worker", "result.report_assembled", { ...diagnostic,
        sourceRevision: options.source.requestToolResults.sourceRevision,
        resultLength: report.length,
      });
      if (options.onWorkerReport) {
        const binding = issueWorkerReportBinding(report, request.requestId);
        if (binding) options.onWorkerReport(binding);
      }
      return report;
    }
    const budget = resolveModelContextBudget({
      runnerConfig: request.runnerConfig,
      agentMode: request.agentMode,
      modelStep: WORKER_RESULT_MODEL_STEP,
      ...(request.modelPreference
        ? { modelPreference: request.modelPreference }
        : {}),
      ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
    });
    const prompt = JSON.stringify({
      kind: "runtime_worker_result_assignment",
      callId: options.source.callId,
      parentCallId: options.source.parentCallId,
      depth: options.source.depth,
      invocationAttempt: options.source.invocationAttempt,
      objective: projectUnsharedWorkerObjective(
        options.source.objective, options.source, options.evidenceAssessment?.contextMessages,
      ),
      ...(!options.evidenceAssessment && options.source.dependencyResults.length > 0
        ? { dependencyResults: options.source.dependencyResults }
        : {}),
    });
    const requestSource =
      projectWorkerRequestSourceProjection(
        options.source.assignmentProvenance,
        options.source,
        request.requestId,
      ) === "assignment_only"
        ? undefined
        : projectRequestSource({
            requestId: request.requestId,
            prompt: request.prompt,
            modelStep: WORKER_RESULT_MODEL_STEP,
            callId: options.source.callId,
          });
    const referenceMessages = options.evidenceAssessment
      ? Object.freeze([
          ...withoutWorkerAttachmentReferences(options.evidenceAssessment.contextMessages),
          buildWorkerEvidenceAssessmentMessage(options.evidenceAssessment),
        ])
      : Object.freeze([
      ...(options.source.coreSkillReadMessages ?? []),
      ...(requestSource ? [buildRequestSourceMessage(requestSource)] : []),
      ...(options.source.requestToolResultsContextMessage
        ? [options.source.requestToolResultsContextMessage]
        : []),
      ...(options.source.operationSupervisionEvidenceContextMessage
        ? [options.source.operationSupervisionEvidenceContextMessage]
        : []),
    ]);
    const context = projectRequestContext({
      instructions: buildWorkerResultInstructions({
        evidenceAssessmentAvailable: options.evidenceAssessment !== undefined,
      }),
      historyMessages: [],
      prompt,
      referenceMessages,
      budget,
      diagnostic,
      onEvent: request.onEvent,
      deferCompactionFailure: true,
    });
    traceDebug("runtime.worker", "result.context.projected", {
      ...diagnostic,
      messageCount: context.messages.length,
      messageCharacterCount: context.messages.reduce(
        (total, message) => total + message.content.length,
        0,
      ),
      dependencyResultCount: options.source.dependencyResults.length,
      dependencyResultSummaryLength: options.source.dependencyResults.reduce(
        (total, result) => total + result.summary.length,
        0,
      ),
      referenceMessageCount: referenceMessages.length,
      requestToolResultCount: options.source.requestToolResults.results.length,
      requestToolResultSummaryLength:
        options.source.requestToolResults.results.reduce(
          (total, result) => total + resultTextCounts(result).summaryChars,
          0,
        ),
      requestToolResultsContextLength:
        options.source.requestToolResultsContextMessage?.content.length ?? 0,
      operationSupervisionEvidenceContextLength:
        options.source.operationSupervisionEvidenceContextMessage?.content
          .length ?? 0,
      estimatedInputTokens: context.budget.estimatedInputTokens,
      availableInputTokens: context.budget.availableInputTokens,
    });
    traceDebug("runtime.worker", "result.model.started", diagnostic);
    modelStarted = true;
    const result = await invokeRepairableRawModelStep({
      request,
      modelStep: WORKER_RESULT_MODEL_STEP,
      messages: context.messages,
      contextCompaction: createPolicyModelStepCompactionController(request, {
        consumer: WORKER_RESULT_MODEL_STEP,
        call: {
          roleId: "worker",
          callId: options.source.callId,
          activationCount: options.source.invocationAttempt,
          objective: options.source.objective,
        },
        sourceRevision: options.source.requestToolResults.sourceRevision,
        superWorkerCompaction: readSuperWorkerCompactionSidecar(
          options.source.requestToolResults,
        ),
        allowedConsumers:
          WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
        scopeId: workerCapabilityContextCompactionScopeId(
          options.source.callId,
        ),
      }, request.executionPolicy.authority),
      timeoutReason: "worker_result_timeout",
      maxRepairAttempts: WORKER_RESULT_MAX_REPAIR_ATTEMPTS,
      validate: validateCompleteWorkerResult,
      buildRepairHint: buildWorkerResultRepairHint,
    });
    traceDebug("runtime.worker", "result.model.completed", {
      ...diagnostic,
      durationMs: Date.now() - startedAt,
      resultLength: result.length,
      requestToolResultCount: options.source.requestToolResults.results.length,
      requestToolResultSummaryLength:
        options.source.requestToolResults.results.reduce(
          (total, toolResult) => total + resultTextCounts(toolResult).summaryChars,
          0,
        ),
      referencedToolExecutionIds:
        options.source.requestToolResults.results.flatMap((toolResult) =>
          result.includes(toolResult.executionId)
            ? [toolResult.executionId]
            : [],
        ),
    });
    return result;
  } catch (error: unknown) {
    traceDebug(
      "runtime.worker",
      modelStarted ? "result.model.failed" : "result.context.rejected",
      {
        ...diagnostic,
        durationMs: Date.now() - startedAt,
        errorType: classifyRuntimeErrorType(error),
      },
    );
    throw error;
  }
}

/** No execution history means the Worker still owns any original content it was assigned. */
function hasWorkerExecutionReportSource(
  source: WorkerResultAuthorSource,
  assessment: WorkerEvidenceAssessmentReceipt,
): boolean {
  if (source.requestToolResults.results.some((result) => result.callId === source.callId)) return true;
  if (source.requestToolResults.results.some((result) => assessment.decision.evidenceRefs.includes(result.executionId))) return true;
  if (source.dependencyResults.length > 0) return true;
  return source.operationSupervisionEvidenceContextMessage !== undefined;
}

function validateCompleteWorkerResult(
  text: string,
  _diagnostics: ModelStepOutputDiagnostics,
): RawModelValidationResult {
  const result = text.trim();
  if (!result) {
    return Object.freeze({
      ok: false,
      stage: "raw_result",
      issues: Object.freeze([
        Object.freeze({
          code: "worker_result_empty",
          path: "result",
          message: "Return one non-empty raw Worker handoff.",
        }),
      ]),
      reason: "invalid_worker_result",
    });
  }
  return Object.freeze({ ok: true, value: result });
}

function validateSource(
  source: WorkerResultAuthorSource,
  diagnostic: WorkerDecisionDiagnosticContext,
  requestId: string,
): void {
  if (
    !Object.isFrozen(source) ||
    source.callId !== diagnostic.callId ||
    source.parentCallId !== diagnostic.parentCallId ||
    source.depth !== diagnostic.depth ||
    source.invocationAttempt !== diagnostic.invocationAttempt ||
    source.objective.trim().length === 0 ||
    !isWorkerCapabilityAssignmentProvenanceValid(
      source.assignmentProvenance,
      source,
      requestId,
    ) ||
    !isRequestToolResultsViewValidForCallScope(
      source.requestToolResults,
      source.callId,
      source.assignmentProvenance !== undefined,
    ) ||
    !Array.isArray(source.dependencyResults) ||
    (source.coreSkillReadMessages !== undefined &&
      (!Array.isArray(source.coreSkillReadMessages) ||
        !Object.isFrozen(source.coreSkillReadMessages) ||
        source.coreSkillReadMessages.some((message) =>
          !message || !Object.isFrozen(message) || message.role !== "user" ||
          message.content.trim().length === 0))) ||
    !Object.isFrozen(source.requestToolResults) ||
    !Number.isSafeInteger(source.requestToolResults.sourceRevision) ||
    source.requestToolResults.sourceRevision < 0 ||
    !Array.isArray(source.requestToolResults.results) ||
    !Object.isFrozen(source.requestToolResults.results) ||
    (source.requestToolResults.results.length > 0 &&
      !source.requestToolResultsContextMessage) ||
    (source.requestToolResultsContextMessage !== undefined &&
      (!Object.isFrozen(source.requestToolResultsContextMessage) ||
        source.requestToolResultsContextMessage.role !== "user" ||
        source.requestToolResultsContextMessage.content.trim().length === 0 ||
        !isRequestToolResultsMessageBoundToView(
          source.requestToolResultsContextMessage,
          source.requestToolResults,
        ))) ||
    (source.operationSupervisionEvidenceContextMessage !== undefined &&
      (!Object.isFrozen(source.operationSupervisionEvidenceContextMessage) ||
        source.operationSupervisionEvidenceContextMessage.role !== "user" ||
        source.operationSupervisionEvidenceContextMessage.content.trim()
          .length === 0))
  ) {
    throw new Error("worker_result_source_context_invalid");
  }
}
