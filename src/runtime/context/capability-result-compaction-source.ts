import { visibleStoredReceipt } from "../orchestration/role-calls/legacy-result-receipt.js";
import { isRecord } from "../validation/strict-record.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../orchestration/role-calls/index.js";
import type { RequestToolResult } from "./request-tool-results.js";
import { projectCanonicalRequestToolResult } from "./canonical-capability-result.js";
import { hasSuperContextContract } from "./super-context-policy.js";
import {
  createSemanticCompactionSha256Fingerprint,
  type SemanticCompactionSource,
} from "./semantic-compaction/contracts.js";

/** Capture full immutable bytes once, independently of the evidence consumer. */
export function createCapabilityResultCompactionSource(
  result: RequestToolResult,
): SemanticCompactionSource {
  if (!result.adapterResult)
    throw new Error("context_compaction_source_adapter_required");
  const content = JSON.stringify({
    executionId: result.executionId,
    callId: result.callId,
    invocationAttempt: result.invocationAttempt,
    capabilityId: result.capabilityId,
    ...(result.declaredEffect ? { declaredEffect: result.declaredEffect } : {}),
    outcome: result.outcome,
    ...("observedEffect" in result ? { observedEffect: result.observedEffect } : {}),
    ...(result.assessment ? { assessment: result.assessment } : {}),
    ...(result.references ? { references: result.references } : {}),
    ...(result.acceptedAction ? { acceptedAction: result.acceptedAction } : {}),
    adapterResult: result.adapterResult,
  });
  return Object.freeze({
    sourceRef: result.executionId,
    sourceFingerprint: createSemanticCompactionSha256Fingerprint(content),
    content,
  });
}

/** Compare the full projected receipt only after authenticating its stored bytes. */
export function matchesCapabilityResultSource(stored: SemanticCompactionSource, visible: SemanticCompactionSource): boolean {
  if (stored.sourceRef !== visible.sourceRef) return false;
  if (stored.sourceFingerprint === visible.sourceFingerprint) return stored.content === visible.content;
  if (createSemanticCompactionSha256Fingerprint(stored.content) !== stored.sourceFingerprint) return false;
  let row: unknown;
  try { row = JSON.parse(stored.content); } catch { return false; }
  return isRecord(row) && Object.hasOwn(row, "observedEffect") &&
    JSON.stringify(visibleStoredReceipt(row)) === visible.content;
}

export function projectCanonicalCapabilityResultCompactionSources(params: {
  head: RoleCallLedgerHead;
  callId: string;
}): readonly SemanticCompactionSource[] {
  if (
    !hasSuperContextContract(params.head.policy.authority, "delegated.worker")
  ) {
    throw new Error("context_compaction_source_policy_invalid");
  }
  const call = params.head.state.calls.find(
    ({ callId }) => callId === params.callId,
  );
  if (!isCanonicalSuperCapabilitySourceCall(params.head, call))
    throw new Error("context_compaction_source_call_invalid");
  return Object.freeze(
    params.head.state.capabilityExecutions
      .filter(
        (execution) =>
          execution.callId === call.callId && execution.status === "settled",
      )
      .map((execution) =>
        createCapabilityResultCompactionSource(
          projectCanonicalRequestToolResult(params.head, execution, "storage"),
        ),
      ),
  );
}

/** SUPER payloads may belong to a Worker or to the canonical Supervisor root. */
export function isCanonicalSuperCapabilitySourceCall(
  head: RoleCallLedgerHead,
  call: RoleCallFrame | undefined,
): call is RoleCallFrame {
  if (!call) return false;
  if (call.roleId === "worker") return true;
  if (call.roleId !== "supervisor") return false;
  if (call.callId !== head.state.rootCallId) return false;
  return call.parentCallId === null && call.depth === 0;
}
