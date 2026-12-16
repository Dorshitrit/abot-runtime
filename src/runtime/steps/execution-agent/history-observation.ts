import { isRequestOnlyToolResult } from "../../capabilities/core-tool-contracts.js";
import { hasExecutionHistoryAuthority } from "../../context/execution-history-policy.js";
import { EXECUTION_TOOL_OBSERVATION_KIND } from "../../../sessions/memory/execution-observation.js";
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
  const executions = head.state.capabilityExecutions.filter(function isSettledRootExecution(execution) {
    return execution.callId === call.callId && execution.status === "settled" &&
      !isRequestOnlyToolResult(execution.capabilityId, execution.controlsJson);
  });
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
    observationContent: JSON.stringify({
      kind: EXECUTION_TOOL_OBSERVATION_KIND,
      requestId: request.requestId,
      results: executions.map((execution) => projectHistoricalResult(head, execution, digests)),
    }),
  };
}

function projectHistoricalResult(
  head: RoleCallLedgerHead,
  execution: RoleCapabilityExecution,
  digests: ReadonlyMap<string, SemanticCompactionDigest>,
) {
  const canonical = projectCanonicalRequestToolResult(head, execution);
  const { acceptedAction: _action, ...historical } = canonical;
  const result = omitRequestScopedResultHandles(historical);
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

/** Media and issued operation inputs are scoped to their producing request. Keep the original evidence. */
function omitRequestScopedResultHandles(result: ReturnType<typeof projectCanonicalRequestToolResult>) {
  const adapter = result.adapterResult;
  if (adapter?.kind !== "registered_tool_execution_result_v1" || (!adapter.result.media && !adapter.operationInputReferences)) return result;
  const { operationInputReferences: _issued, ...persistentAdapter } = adapter;
  const { media: _media, ...textualResult } = adapter.result;
  return { ...result, adapterResult: { ...persistentAdapter, result: textualResult } };
}
