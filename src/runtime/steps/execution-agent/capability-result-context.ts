import type { ChatMessage } from "../../../model-gateway/types.js";
import { projectCanonicalRequestToolResult } from "../../context/canonical-capability-result.js";
import { projectInlineOutputSummaryDelta, projectSourceBoundSummaryDelta } from "../../context/source-bound-summary-delta.js";
import {
  createSemanticCompactionSha256Fingerprint,
  type SemanticCompactionSource,
} from "../../context/semantic-compaction/contracts.js";
import type {
  RoleCallLedgerHead,
  RoleCapabilityExecution,
} from "../../orchestration/role-calls/index.js";
import {
  allocateExecutionResultWindow,
  type ExecutionResultBudget,
} from "./capability-result-budget.js";
import {
  buildExecutionResultWindowNotice,
  omitRepresentedExecutionOutputPreview,
  projectWindowedAdapterResult,
  type ExecutionResultWindow,
} from "../../context/execution-result-window.js";

export const EXECUTION_CAPABILITY_RESULT_MESSAGE_KIND =
  "runtime_execution_capability_result_v1" as const;
export const EXECUTION_CAPABILITY_TOOL_NAME = "runtime_capability" as const;

/**
 * The ledger and saved sources keep the original receipt. The model sees shared text once.
 */
export function buildExecutionCapabilityResultMessage(
  head: RoleCallLedgerHead,
  execution: RoleCapabilityExecution,
  projection: "canonical" | "model" | "compactor" = "canonical",
  window?: ExecutionResultWindow,
): ChatMessage {
  if (execution.status !== "settled" || execution.exactResult === undefined) {
    throw new Error("execution_agent_continuation_result_invalid");
  }
  if (window && projection === "canonical") {
    throw new Error("execution_agent_result_window_projection_invalid");
  }
  const canonical = projectCanonicalRequestToolResult(head, execution);
  const shown = window ? projectWindowedAdapterResult(execution.exactResult, window) : execution.exactResult;
  const summary = projection === "canonical" ? canonical.summary : projectModelSummary(canonical, shown, projection);
  return Object.freeze({
    role: "tool" as const,
    content: JSON.stringify({
      kind: EXECUTION_CAPABILITY_RESULT_MESSAGE_KIND,
      authority: "canonical_role_call_ledger",
      presenceEffect: "runtime_result_only_not_user_intent",
      invocationAttempt: execution.invocationAttempt,
      result: {
        executionId: execution.executionId,
        capabilityId: execution.capabilityId,
        outcome: canonical.outcome,
        observedEffect: canonical.observedEffect,
        ...(summary === undefined ? {} : { summary }),
        adapterResult: projection === "canonical" ? shown : omitRepresentedExecutionOutputPreview(shown),
        ...(window ? { presentation: buildExecutionResultWindowNotice(window, execution.exactResult) } : {}),
      },
    }),
    toolCallId: execution.executionId,
    toolName: EXECUTION_CAPABILITY_TOOL_NAME,
  });
}

/**
 * Project only the requested tool source. Other source kinds and stored fingerprints stay canonical.
 */
export function createExecutionResultSourceInputProjection(
  head: RoleCallLedgerHead,
  callId: string,
  budget: ExecutionResultBudget,
): (source: SemanticCompactionSource) => SemanticCompactionSource {
  const executions = head.state.capabilityExecutions.filter(function isSettledExecutionOfCall(execution) {
    if (execution.callId !== callId) return false;
    return execution.status === "settled";
  });
  const bySourceRef = new Map<string, RoleCapabilityExecution>(
    executions.map(execution => [`tool-result:${execution.executionId}`, execution]),
  );
  const inputs = new WeakMap<SemanticCompactionSource, SemanticCompactionSource>();
  return (source) => {
    const cached = inputs.get(source);
    if (cached) return cached;
    const execution = bySourceRef.get(source.sourceRef);
    if (!execution) return source;
    // Only the canonical source from this execution may be replaced by its model view.
    const original = buildExecutionCapabilityResultSource(head, execution);
    if (source.sourceFingerprint !== original.sourceFingerprint || source.content !== original.content) return source;
    const window = allocateExecutionResultWindow(execution, budget);
    const content = JSON.stringify(buildExecutionCapabilityResultMessage(head, execution, "compactor", window));
    const projected = content === source.content ? source : Object.freeze({
      sourceRef: source.sourceRef, sourceFingerprint: createSemanticCompactionSha256Fingerprint(content), content,
    });
    inputs.set(source, projected);
    return projected;
  };
}

/** Reuse the original native-message identity for compaction and approval resume. */
export function buildExecutionCapabilityResultSource(
  head: RoleCallLedgerHead,
  execution: RoleCapabilityExecution,
): SemanticCompactionSource {
  const content = JSON.stringify(
    buildExecutionCapabilityResultMessage(head, execution),
  );
  return Object.freeze({
    sourceRef: `tool-result:${execution.executionId}`,
    sourceFingerprint: createSemanticCompactionSha256Fingerprint(content),
    content,
  });
}

function projectModelSummary(
  result: ReturnType<typeof projectCanonicalRequestToolResult>,
  shown: NonNullable<RoleCapabilityExecution["exactResult"]>,
  recipient: "model" | "compactor",
): string | undefined {
  if (result.adapterResult?.kind !== "registered_tool_execution_result_v1") return result.summary;
  if (shown.kind !== "registered_tool_execution_result_v1") return result.summary;
  const output = shown.result.output;
  if (result.summary === result.adapterResult.result.output || result.summary === output) return undefined;
  // A compaction finding can outlive this receipt. Supply the original text as evidence.
  if (recipient === "compactor") return result.summary;
  // Both delta formats must be reconstructable from the text in this message.
  return projectInlineOutputSummaryDelta(output, result.summary)
    ?? projectSourceBoundSummaryDelta(output, result.summary)
    ?? result.summary;
}
