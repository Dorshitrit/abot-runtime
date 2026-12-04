import type { ChatMessage } from "../../../model-gateway/types.js";
import { projectCanonicalRequestToolResult } from "../../context/canonical-capability-result.js";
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
  projectWindowedAdapterResult,
  type ExecutionResultWindow,
} from "../../context/execution-result-window.js";

export const EXECUTION_CAPABILITY_RESULT_MESSAGE_KIND =
  "runtime_execution_capability_result_v1" as const;
export const EXECUTION_CAPABILITY_TOOL_NAME = "runtime_capability" as const;

/**
 * Canonical bytes stay stable; only the model view may omit an exact duplicate
 * or show the window that the result budget left for this result.
 */
export function buildExecutionCapabilityResultMessage(
  head: RoleCallLedgerHead,
  execution: RoleCapabilityExecution,
  projection: "canonical" | "model" = "canonical",
  window?: ExecutionResultWindow,
): ChatMessage {
  if (execution.status !== "settled" || execution.exactResult === undefined) {
    throw new Error("execution_agent_continuation_result_invalid");
  }
  if (window && projection !== "model") {
    throw new Error("execution_agent_result_window_projection_invalid");
  }
  const canonical = projectCanonicalRequestToolResult(head, execution);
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
        ...(canOmitDuplicateSummary(projection, canonical)
          ? {}
          : { summary: canonical.summary }),
        adapterResult: window
          ? projectWindowedAdapterResult(execution.exactResult, window)
          : execution.exactResult,
        ...(window ? { presentation: buildExecutionResultWindowNotice(window) } : {}),
      },
    }),
    toolCallId: execution.executionId,
    toolName: EXECUTION_CAPABILITY_TOOL_NAME,
  });
}

/**
 * The compactor reads a windowed result exactly as the agent saw it, so text that was never
 * shown is never summarized. The stored source identity stays canonical.
 */
export function createExecutionResultSourceInputProjection(
  head: RoleCallLedgerHead,
  callId: string,
  budget: ExecutionResultBudget,
): (source: SemanticCompactionSource) => SemanticCompactionSource {
  let windowedInputs: ReadonlyMap<string, SemanticCompactionSource> | undefined;
  return (source) => {
    windowedInputs ??= projectWindowedResultSourceInputs(head, callId, budget);
    return windowedInputs.get(source.sourceRef) ?? source;
  };
}

function projectWindowedResultSourceInputs(
  head: RoleCallLedgerHead,
  callId: string,
  budget: ExecutionResultBudget,
): ReadonlyMap<string, SemanticCompactionSource> {
  const inputs = new Map<string, SemanticCompactionSource>();
  const executions = head.state.capabilityExecutions.filter(function isSettledExecutionOfCall(execution) {
    if (execution.callId !== callId) return false;
    return execution.status === "settled";
  });
  for (const execution of executions) {
    const window = allocateExecutionResultWindow(execution, budget);
    if (!window) continue;
    const content = JSON.stringify(buildExecutionCapabilityResultMessage(head, execution, "model", window));
    const sourceRef = `tool-result:${execution.executionId}`;
    inputs.set(sourceRef, Object.freeze({
      sourceRef, sourceFingerprint: createSemanticCompactionSha256Fingerprint(content), content,
    }));
  }
  return inputs;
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

function canOmitDuplicateSummary(
  projection: "canonical" | "model",
  result: ReturnType<typeof projectCanonicalRequestToolResult>,
): boolean {
  if (projection !== "model") return false;
  if (result.adapterResult?.kind !== "registered_tool_execution_result_v1")
    return false;
  return result.summary === result.adapterResult.result.output;
}
