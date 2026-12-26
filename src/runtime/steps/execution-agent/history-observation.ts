import { canRetainToolResult, hasExecutionHistoryAuthority } from "../../context/execution-history-policy.js";
import { EXECUTION_TOOL_OBSERVATION_KIND, serializeToolObservation } from "../../../sessions/memory/execution-observation.js";
import { projectCanonicalRequestToolResult } from "../../context/canonical-capability-result.js";
import { resolveExecutionEvidenceCheckpoint } from "../../context/execution-compaction-checkpoint-selection.js";
import { projectExecutionCompactionObjective } from "../../context/execution-compaction-objective.js";
import type { SemanticCompactionDigest } from "../../context/semantic-compaction/contracts.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import type { RequestObservation } from "../../request/result.js";
import { buildExecutionCapabilityResultSource } from "./capability-result-context.js";

/** Save one representation of settled EA tool evidence beside its conversation turn. */
export function projectExecutionHistoryObservation(
  request: RequestExecutionScope,
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): RequestObservation | undefined {
  if (!hasExecutionHistoryAuthority(request.executionPolicy.authority)) return undefined;
  if (!isBoundExecutionHistorySource(request, head, call))
    throw new Error("execution_history_source_binding_invalid");
  const executions = head.state.capabilityExecutions.filter(execution =>
    execution.callId === call.callId && canRetainToolResult(execution));
  if (executions.length === 0) return undefined;
  const updates = resolveRequestSteeringInbox(request.requestSteering).snapshot().updates;
  const checkpoint = resolveExecutionEvidenceCheckpoint({
    requestId: request.requestId,
    prompt: request.prompt,
    objective: projectExecutionCompactionObjective(request.prompt, updates),
    callId: call.callId,
    store: request.contextCompactionStore,
    updates,
    sourceRevision: head.revision,
  });
  const digests = new Map(checkpoint?.sourceDigests.map((source) => [source.sourceRef, source]));
  return {
    observationContent: serializeToolObservation(
      EXECUTION_TOOL_OBSERVATION_KIND, request.requestId,
      executions.map((execution) => projectHistoricalResult(head, execution, digests)),
    ),
  };
}

function projectHistoricalResult(
  head: RoleCallLedgerHead,
  execution: RoleCapabilityExecution,
  digests: ReadonlyMap<string, SemanticCompactionDigest>,
) {
  const canonical = projectCanonicalRequestToolResult(head, execution);
  const { acceptedAction: _action, ...historical } = canonical;
  const result = omitRequestMedia(historical);
  const digest = digests.get(`tool-result:${execution.executionId}`);
  if (!digest) return { ...result, representation: "original" as const };
  const source = buildExecutionCapabilityResultSource(head, execution);
  if (digest.sourceFingerprint !== source.sourceFingerprint)
    return { ...result, representation: "original" as const };
  const { adapterResult: _adapter, assessment: _assessment, ...receipt } = result;
  return { ...receipt, representation: "compacted" as const, summary: digest.digest };
}

function isBoundExecutionHistorySource(
  request: RequestExecutionScope,
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): boolean {
  if (head.state.requestId !== request.requestId) return false;
  return head.state.rootCallId === call.callId;
}

function omitRequestMedia(result: ReturnType<typeof projectCanonicalRequestToolResult>) {
  const adapter = result.adapterResult;
  if (adapter?.kind !== "registered_tool_execution_result_v1" || !adapter.result.media) return result;
  const { media: _media, ...textualResult } = adapter.result;
  return { ...result, adapterResult: { ...adapter, result: textualResult } };
}
