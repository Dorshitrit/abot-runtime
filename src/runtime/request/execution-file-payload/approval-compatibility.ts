import { isDeepStrictEqual } from "node:util";
import { FILE_PAYLOAD_TOOL_HANDOFF, FILE_PAYLOAD_TOOL_REQUESTED } from "../../capabilities/file-payload-tool-handoff.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import type { PreparedApprovalGroup } from "../../orchestration/worker-capabilities/approval-contracts.js";

type LegacyStep = { ids: readonly string[]; controls?: Record<string, unknown> };

/** Previously saved approvals bypass RAW parsing. Reject only a parked operation that
 * belongs to the retired writer protocol, before an adapter can restore or execute it.
 */
export function assertFilePayloadApprovalCompatible(params: Readonly<{
  head: RoleCallLedgerHead;
  call: RoleCallFrame;
  group: PreparedApprovalGroup;
}>): void {
  const { head, call, group } = params;
  if (head.policy.authority.rootContractId !== "execution_agent" || call.callId !== head.state.rootCallId) return;
  const token = group.executionFreshnessToken;
  const steeringVersion = token?.kind === "request_steering_v1" ? token.version : undefined;
  const groups = new Map<number, RoleCapabilityExecution[]>();
  for (const execution of head.state.capabilityExecutions) {
    if (execution.callId !== call.callId) continue;
    const siblings = groups.get(execution.invocationAttempt) ?? [];
    siblings.push(execution);
    groups.set(execution.invocationAttempt, siblings);
  }
  // An old handoff scheduled its tool(s), then its original write. Nested requests
  // came before the remaining siblings. An unrelated activation ends this lineage.
  const expected: LegacyStep[] = [];
  let nextAttempt = 0;
  for (const [attempt, entries] of groups) {
    const step = expected.shift();
    const active = step && nextAttempt === attempt && matches(step, entries);
    if (attempt === group.invocationAttempt) {
      if (active) throw new Error("execution_file_handoff_approval_incompatible");
      return;
    }
    if (!active) expected.length = 0;
    expected.unshift(...entries.flatMap(entry => legacySteps(entry, steeringVersion)));
    nextAttempt = attempt + 1;
  }
}

function matches(step: LegacyStep, entries: readonly RoleCapabilityExecution[]): boolean {
  // Identical selections could be collapsed before admission.
  if (!isDeepStrictEqual(new Set(step.ids), new Set(entries.map(entry => entry.capabilityId)))) return false;
  return !step.controls || (entries.length === 1 && isDeepStrictEqual(step.controls, JSON.parse(entries[0]!.controlsJson)));
}

function legacySteps(entry: RoleCapabilityExecution, steeringVersion?: number): LegacyStep[] {
  if (entry.status !== "settled" || entry.outcome !== "failed") return [];
  const envelope = entry.exactResult;
  if (envelope?.kind !== "generic_capability_result_v1" || envelope.ok !== false) return [];
  const result = record(envelope.payload);
  if (result?.kind !== "runtime_capability_rejection_v1" || result.authority !== "runtime" ||
      result.stage !== "before_external_execution" || result.code !== FILE_PAYLOAD_TOOL_REQUESTED) return [];
  const handoff = record(result.fileAuthoringContinuation);
  if (handoff?.kind !== FILE_PAYLOAD_TOOL_HANDOFF || handoff.invocationAttempt !== entry.invocationAttempt ||
      (steeringVersion !== undefined && handoff.steeringVersion !== steeringVersion)) return [];
  const pending = record(handoff.pending);
  const controls = record(pending?.controls);
  if (pending?.capabilityId !== entry.capabilityId || !controls || typeof handoff.toolDecision !== "string" ||
      !isDeepStrictEqual(controls, JSON.parse(entry.controlsJson))) return [];
  let decision;
  try { decision = record(record(JSON.parse(handoff.toolDecision))?.decision); }
  catch { return []; }
  const ids = decision?.action === "invoke_capability" ? [decision.capabilityId]
    : decision?.action === "invoke_capabilities" && Array.isArray(decision.invocations)
      ? decision.invocations.map(item => record(item)?.capabilityId) : [];
  if (!ids.length || !ids.every((id): id is string => typeof id === "string")) return [];
  return [{ ids }, { ids: [entry.capabilityId], controls }];
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}
