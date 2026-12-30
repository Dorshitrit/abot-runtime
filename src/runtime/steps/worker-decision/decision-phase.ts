import type { WorkerReportBinding } from "../../orchestration/role-calls/worker-report-binding.js";
import { completeWorkerHandoffEvidence } from "./worker-handoff-compaction.js";
import { workerCompactionIntegrityInput, assertWorkerCheckpointApplicable, readWorkerCompactionCheckpoint } from "./compaction-integrity.js";
import { readSuperWorkerCompactionSidecar } from "../../context/super-worker-compaction-sidecar.js";
import { invokeStructuredModelStep, StructuredModelInvalidOutputError } from "../../model/invoke-structured-step.js";
import { buildCompactedRequestToolResultsMessage } from "../../context/request-tool-results.js";
import { createPolicyModelStepCompactionController } from "../../context/super-compaction/routing.js";
import { hasSuperContextContract } from "../../context/super-context-policy.js";
import { withSuperFileWriteEvidence } from "../../context/super-file-write-evidence.js";
import { workerCapabilityContextCompactionScopeId, WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../../orchestration/worker-capabilities/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { classifyRuntimeErrorType } from "../../observability/error-type.js";
import { type WorkerControlDecision, type WorkerDecisionStepResult, type WorkerDecisionDiagnosticContext, WORKER_DECISION_MODEL_STEP } from "./contracts.js";
import { traceWorkerModelCompleted, traceWorkerModelFailed, traceWorkerModelStarted } from "./diagnostics.js";
import { buildWorkerDecisionInput } from "./input.js";
import { prepareWorkerControlsReference } from "./controls-reference.js";
import { workerSelectionStreamPolicy } from "./selection-stream.js";
import type { WorkerDecisionInputOptions } from "./input/types.js";
import { parseWorkerDecisionOutput } from "./parser.js";
import { runWorkerResultAuthor } from "./result-author.js";
import { assertWorkerEvidenceAssessmentApplicable, type WorkerEvidenceAssessmentReceipt } from "./evidence-assessment.js";
import { canFuseWorkerEvidenceAndSelection, runWorkerFusedDecision } from "./fused-decision.js";

type WorkerDecisionPhaseResult = Readonly<{
  decision: WorkerDecisionStepResult;
  evidenceAssessment?: WorkerEvidenceAssessmentReceipt;
}>;

export async function runWorkerDecisionPhase(
  request: RequestExecutionScope,
  options: WorkerDecisionInputOptions,
): Promise<WorkerDecisionPhaseResult> {
  let input = await prepareWorkerDecisionInput(request, options);
  const authority = options.capabilitySource?.head.policy.authority;
  const usesEvidenceStep = authority !== undefined &&
    hasSuperContextContract(authority, "delegated.worker");
  let evidenceAssessment = options.evidenceAssessment;
  if (canFuseWorkerEvidenceAndSelection(options, usesEvidenceStep)) {
    const fused = await runWorkerFusedDecision(request, options, input);
    evidenceAssessment = fused.evidenceAssessment;
    if (fused.decision.action !== "return_result") {
      return { decision: fused.decision, evidenceAssessment };
    }
  }
  if (usesEvidenceStep && !evidenceAssessment) {
    throw new Error("worker_evidence_assessment_required");
  }
  if (evidenceAssessment) {
    assertWorkerEvidenceAssessmentApplicable(evidenceAssessment, request, options);
    if (!evidenceAssessment.decision.requiresExecution) {
      const source = await completeWorkerHandoffEvidence(request, options, input);
      assertWorkerEvidenceAssessmentApplicable(evidenceAssessment, request, options);
      let workerReportBinding: WorkerReportBinding | undefined;
      const result = await runWorkerResultAuthor(request, {
        onWorkerReport(binding) { workerReportBinding = binding; },
        diagnostic: input.diagnostic,
        source,
        evidenceAssessment,
      });
      assertWorkerEvidenceAssessmentApplicable(evidenceAssessment, request, options);
      return { decision: { action: "return_result", result, ...(workerReportBinding ? { workerReportBinding } : {}) }, evidenceAssessment };
    }
    options = { ...options, evidenceAssessment };
    input = await prepareWorkerDecisionInput(request, options);
  }
  const diagnostic: WorkerDecisionDiagnosticContext = input.diagnostic;
  const startedAt = Date.now();

  traceWorkerModelStarted({
    diagnostic,
    messageCount: input.context.messages.length,
    messageCharacterCount: input.context.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    ),
    allowedActions: input.allowedActions,
  });

  let controlDecision: WorkerControlDecision;
  try {
    let controller = createPolicyModelStepCompactionController(request, {
      projectForCompaction: input.projectForCompaction,
      consumer: input.modelStep,
      call: options.call,
      sourceRevision: options.requestToolResults.sourceRevision,
      superWorkerCompaction: readSuperWorkerCompactionSidecar(options.requestToolResults),
      requireSuperWorkerSources: workerCompactionIntegrityInput(request, options.capabilitySource) !== undefined,
      allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
      scopeId: workerCapabilityContextCompactionScopeId(options.call.callId),
    }, request.executionPolicy.authority);
    const refining = usesEvidenceStep && diagnostic.decisionPhase === "capability_execution";
    if (refining) {
      controller = await withSuperFileWriteEvidence(controller, request, {
        head: options.capabilitySource?.head, callId: options.call.callId, toolResults: options.requestToolResults,
      });
    }
    const reference = refining
      ? await prepareWorkerControlsReference(request.workerCapabilities.provider, input, controller)
      : undefined;
    controlDecision = await invokeStructuredModelStep({
      request,
      modelStep: input.modelStep,
      format: input.format,
      streamRepetition: workerSelectionStreamPolicy(input, "direct"),
      messages: input.context.messages,
      contextCompaction: reference?.controller ?? controller,
      refreshRepairInput: usesEvidenceStep && input.controlRepair ? async () => {
        const offer = input.controlRepair;
        if (!offer?.executionIds.some(id => !offer.resolve(id))) return;
        input = await prepareWorkerDecisionInput(request, options);
        return { format: input.format, messages: input.context.messages };
      } : undefined,
      timeoutReason: "worker_decision_timeout",
      invalidOutputReason: "invalid_worker_decision",
      parse: (text) => {
        const parsed = parseWorkerDecisionOutput(text, diagnostic, {
          availableCapabilities: input.availableCapabilities,
          maxBatchCapabilityExecutions: input.maxBatchCapabilityExecutions,
          decisionPhase: diagnostic.decisionPhase,
          allowedActions: input.allowedActions,
          controlRepair: input.controlRepair,
          ...(input.pendingCapabilitySelection
            ? {
                pendingCapabilitySelection: input.pendingCapabilitySelection,
              }
            : {}),
          ...(input.pendingCapabilityBatchSelection
            ? {
                pendingCapabilityBatchSelection:
                  input.pendingCapabilityBatchSelection,
              }
            : {}),
        });
        return parsed;
      },
    });
    reference?.bind(controlDecision);
    traceWorkerModelCompleted({
      diagnostic,
      decision: controlDecision,
      durationMs: Date.now() - startedAt,
    });
  } catch (error: unknown) {
    traceWorkerModelFailed({
      diagnostic,
      durationMs: Date.now() - startedAt,
      errorType: classifyRuntimeErrorType(error),
      invalidStructuredOutput:
        error instanceof StructuredModelInvalidOutputError,
    });
    throw error;
  }
  if (evidenceAssessment) {
    assertWorkerEvidenceAssessmentApplicable(evidenceAssessment, request, options);
  }
  if (controlDecision.action !== "return_result") {
    return { decision: controlDecision, ...(evidenceAssessment ? { evidenceAssessment } : {}) };
  }
  const resultAuthorSource = await completeWorkerHandoffEvidence(
    request,
    options,
    input,
  );
  const result = await runWorkerResultAuthor(request, {
    diagnostic,
    source: resultAuthorSource,
  });
  return Object.freeze({ decision: { action: "return_result" as const, result } });
}

async function prepareWorkerDecisionInput(
  request: RequestExecutionScope,
  options: Parameters<typeof buildWorkerDecisionInput>[1],
): Promise<ReturnType<typeof buildWorkerDecisionInput>> {
  const store = request.contextCompactionStore;
  const scopeId = workerCapabilityContextCompactionScopeId(options.call.callId);
  const previous = store
    ? readWorkerCompactionCheckpoint(
        store,
        options.requestToolResults,
        scopeId,
        WORKER_DECISION_MODEL_STEP,
      )
    : undefined;
  if (previous) {
    assertWorkerCheckpointApplicable(request, options.call, previous);
  }
  return buildWorkerDecisionInput(request, {
    ...options,
    ...(previous
      ? {
          requestToolResultsContextMessage:
            buildCompactedRequestToolResultsMessage(
              options.requestToolResults,
              previous,
              workerCompactionIntegrityInput(request, options.capabilitySource),
            ),
        }
      : {}),
  });
}
