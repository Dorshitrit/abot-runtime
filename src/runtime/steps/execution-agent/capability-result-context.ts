import type { ChatMessage } from "../../../model-gateway/types.js";
import { projectCanonicalRequestToolResult } from "../../context/canonical-capability-result.js";
import { legacyExecutionFingerprintFields, storedExactResult } from "../../orchestration/role-calls/checkpoint-fingerprints.js";
import {
  createSemanticCompactionSha256Fingerprint,
  type SemanticCompactionSource,
} from "../../context/semantic-compaction/contracts.js";
import type {
  RoleCallLedgerHead,
  RoleCapabilityExecution,
} from "../../orchestration/role-calls/index.js";
import { omitRepresentedExecutionOutputPreview } from "../../context/execution-result-window.js";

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
): ChatMessage {
  if (execution.status !== "settled" || execution.exactResult === undefined) {
    throw new Error("execution_agent_continuation_result_invalid");
  }
  const canonical = projectCanonicalRequestToolResult(head, execution);
  // Preserve saved source fingerprints. Model views use the normalized receipt even on approval resume.
  const receipt = projection === "canonical" ? storedExactResult(execution)! : canonical.adapterResult;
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
        ...(projection === "canonical" ? legacyExecutionFingerprintFields(execution) : {}),
        ...(canonical.assessment ? { assessment: canonical.assessment } : {}),
        adapterResult: projection === "canonical" ? receipt : omitRepresentedExecutionOutputPreview(receipt),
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
    const content = JSON.stringify(buildExecutionCapabilityResultMessage(head, execution, "compactor"));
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
