import type { ChatMessage } from "../../../model-gateway/types.js";
import { emitRuntimeStatus } from "../../events/runtime-status.js";
import { ModelInputBudgetExceededError } from "../../context/request-context-budget.js";
import { createOutputRetryClaim } from "../../model/provider-completion.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import {
  invokeStructuredModelStep,
  StructuredModelInvalidOutputError,
  type StructuredModelParseResult,
} from "../../model/invoke-structured-step.js";
import type { RoleExecutor } from "../../orchestration/role-executors/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import type { RequestRoleExecutionHandoff } from "../../request/result.js";
import { traceDebug } from "../../observability/debug-logger.js";
import {
  type AuditorAssignment, parseExecutionAgentAuditObjective,
} from "./contracts.js";
import { buildAuditorDecisionInput, resolveAuditorBudget } from "./input.js";
import { createAuditorSourceLookup } from "./source-lookup.js";
import { parseAuditorDecisionOutput } from "./parser.js";
import { projectAuditorAssignment } from "./projection.js";
import { projectAuditorInputState } from "./audit-input-state.js";
import {
  projectAuditorWorkEvidence,
  fingerprintAuditorBundle,
} from "./evidence-inventory.js";
import {
  bindAuditorEvidence,
  AuditorEvidenceAdmissionError,
} from "./evidence-binding.js";
import { parseAuditorEvidenceSelection } from "./evidence-selection.js";
import {
  failedAuditorAdvisory,
  settleAuditorAdvisory,
} from "./advisory-receipt.js";

import { AuditorAdvisoryCapacityError } from "./advisory-result-budget.js";

export const EXECUTION_AGENT_AUDITOR_EXECUTOR: RoleExecutor<
  RequestExecutionScope,
  RequestRoleExecutionHandoff
> = Object.freeze({
  roleId: "reviewer",
  async execute({ context, call, ledger, continuation }) {
    const head = ledger.current();
    let assignment = projectAuditorAssignment(context, head, call);
    if (continuation)
      return failedAuditorAdvisory(
        assignment,
        "auditor_continuation_unsupported",
      );
    emitRuntimeStatus(context, {
      stage: "reviewer",
      phase: "reviewing",
      message: "Auditing the recorded results...",
    });
    const objective = parseExecutionAgentAuditObjective(call.objective!);
    const source = projectAuditorWorkEvidence(head, assignment.callerCallId);
    const state = projectAuditorInputState(
      head,
      assignment.callerCallId,
      objective.requestSteeringVersion,
      objective.criterionIds,
      source,
    );
    if (!state.available)
      return failedAuditorAdvisory(assignment, state.reason);
    try {
      const selectedIds =
        assignment.pendingEvidenceIds ??
        (
          await invokeAuditorPhase(
            context,
            buildAuditorDecisionInput(context, assignment, "selection"),
            (text) => parseAuditorEvidenceSelection(text, assignment),
          )
        ).selectedEvidenceIds;
      assignment = bindAuditorEvidence(assignment, source, selectedIds);
      const decision = await reviewSelectedEvidence(context, head, assignment);
      traceDebug("runtime.auditor", "review.completed", {
        requestId: context.requestId,
        callId: call.callId,
        phase: "review",
        workFingerprint: assignment.workFingerprint,
        bundleFingerprint: fingerprintAuditorBundle(
          assignment.workFingerprint,
          selectedIds,
        ),
        verdict: decision.verdict,
        requestedEvidenceIds: decision.requestedEvidenceIds,
        requestedEvidenceCount: decision.requestedEvidenceIds.length,
      });
      return settleAuditorAdvisory(assignment, decision);
    } catch (error: unknown) {
      const reason = auditorFailureReason(error);
      if (!reason) throw error;
      traceDebug("runtime.auditor", "evidence.rejected", {
        requestId: context.requestId,
        callId: call.callId,
        phase:
          assignment.selectedEvidenceIds.length > 0 ? "review" : "selection",
        workFingerprint: assignment.workFingerprint,
        selectedEvidenceCount: assignment.selectedEvidenceIds.length,
        reason,
      });
      return failedAuditorAdvisory(assignment, reason);
    }
  },
});

type AuditorInput = ReturnType<typeof buildAuditorDecisionInput>;

async function reviewSelectedEvidence(
  request: RequestExecutionScope, head: RoleCallLedgerHead, assignment: AuditorAssignment,
) {
  let lookup = createAuditorSourceLookup(head, assignment, resolveAuditorBudget(request));
  const takeOutputRetry = createOutputRetryClaim();
  const excerpts: ChatMessage[] = [];
  for (;;) {
    const input = buildAuditorDecisionInput(request, assignment, "review", { offer: lookup?.offer, excerpts });
    const parseLookup = lookup?.parse;
    let parsedOutput = false;
    try {
      const next = await invokeAuditorPhase(request, input, text => {
        parsedOutput = true;
        return parseAuditorDecisionOutput(text, assignment, parseLookup && (record => parseLookup(record, excerpts.length)));
      }, takeOutputRetry);
      if ("verdict" in next) return next;
      if (!lookup) throw new Error("auditor_lookup_not_offered");
      excerpts.push(lookup.collect(next));
      if (!lookup.offer.remainingLookups) lookup = undefined;
    } catch (error) {
      // Only reduce optional context before dispatch. Never restart a repair or a provider failure.
      if (parsedOutput || !isReviewAdmissionOverflow(error)) throw error;
      if (excerpts.length > 1) excerpts.shift();
      else if (lookup) lookup = undefined;
      else if (excerpts.length) excerpts.shift();
      else throw error;
    }
  }
}

function isReviewAdmissionOverflow(error: unknown) {
  return error instanceof ModelInputBudgetExceededError &&
    error.message === "request_context_final_envelope_exceeds_window";
}

async function invokeAuditorPhase<T>(
  request: RequestExecutionScope,
  input: AuditorInput,
  parse: (text: string) => StructuredModelParseResult<T>,
  takeOutputRetry?: () => boolean,
): Promise<T> {
  traceDebug("runtime.auditor", "phase.started", {
    requestId: request.requestId,
    callId: input.assignment.auditId,
    phase: input.phase,
    workFingerprint: input.assignment.workFingerprint,
    inventoryCount: input.assignment.inventory.length,
    selectedEvidenceIds: input.assignment.selectedEvidenceIds,
    selectedEvidenceCount: input.assignment.evidence.length,
    selectedEvidenceChars: input.selectedEvidenceChars,
    reusedCompactedSourceCount: input.reusedCompactedSourceCount,
    canonicalEvidenceChars: input.assignment.evidence.reduce(
      (total, entry) => total + JSON.stringify(entry).length,
      0,
    ),
  });
  return invokeStructuredModelStep({
    request,
    modelStep: input.modelStep,
    format: input.format,
    messages: input.context.messages,
    contextRetention: "exact",
    takeOutputRetry,
    timeoutReason: "auditor_decision_timeout",
    invalidOutputReason: "invalid_auditor_decision",
    parse,
  });
}

function auditorFailureReason(error: unknown): string | undefined {
  if (error instanceof StructuredModelInvalidOutputError)
    return "invalid_auditor_decision";
  if (error instanceof AuditorEvidenceAdmissionError) return error.message;
  if (error instanceof AuditorAdvisoryCapacityError) return error.message;
  if (!(error instanceof Error)) return undefined;
  if (error.message === "request_context_required_content_exceeds_budget")
    return "auditor_exact_context_exceeds_budget";
  if (error.message === "request_context_pinned_content_exceeds_budget")
    return "auditor_exact_context_exceeds_budget";
  if (error.message === "request_context_compaction_required")
    return "auditor_exact_context_requires_compaction";
  if (error.message === "request_context_final_envelope_exceeds_window")
    return "auditor_exact_context_exceeds_budget";
  if (error.message === "model_context_window_exceeded")
    return "auditor_exact_context_exceeds_budget";
  return undefined;
}
