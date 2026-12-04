import type { ChatMessage } from "../../../model-gateway/types.js";
import { projectAcceptedCapabilityAction } from "../../context/accepted-capability-action.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionSource } from "../../context/semantic-compaction/contracts.js";
import type { OptionalProviderContextProjection } from "../../model/context-compaction-contracts.js";
import type { CapabilityJsonObject } from "../../orchestration/capability-adapters/result.js";
import type { RoleCallLedgerHead, RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import { projectOperationInputCheckpointExcerpts } from "./operation-input-checkpoint-excerpts.js";
import { EXECUTION_CAPABILITY_TOOL_NAME } from "./capability-result-context.js";

const MAX_SCOPE_BYTES = 1_024;
const MAX_SCOPE_STRING_BYTES = 256;

/** Accepted controls can include large payloads. Only complete compact scalar values describe the origin here. */
function projectOriginControls(controls: CapabilityJsonObject) {
  const selected: Record<string, string | number | boolean | null> = Object.create(null);
  let bytes = 2;
  let partial = false;
  for (const [key, value] of Object.entries(controls)) {
    if ((value !== null && typeof value === "object") ||
        (typeof value === "string" && Buffer.byteLength(value) > MAX_SCOPE_STRING_BYTES)) {
      partial = true;
      continue;
    }
    const cost = Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(JSON.stringify(value)) + 2;
    if (bytes + cost > MAX_SCOPE_BYTES) { partial = true; continue; }
    bytes += cost;
    selected[key] = value;
  }
  return { controls: Object.freeze(selected), ...(partial ? { partialControls: true } : {}) };
}

/** Bind passive, exact inputs to checkpoint messages minted by this request's compaction owner. */
export function createExecutionOperationInputProjection(
  head: RoleCallLedgerHead, callId: string, executions: readonly RoleCapabilityExecution[], sources: readonly SemanticCompactionSource[],
) {
  const origins = executions.flatMap((execution, index) => {
    const result = execution.exactResult;
    if (execution.callId !== callId || execution.status !== "settled" || execution.outcome !== "succeeded" ||
        result?.kind !== "registered_tool_execution_result_v1" || !result.result.ok || !result.operationInputReferences?.length) return [];
    const source = sources[index]!;
    const accepted = projectAcceptedCapabilityAction(head, execution);
    return [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, row: Object.freeze({
      executionId: execution.executionId, capabilityId: execution.capabilityId, ...projectOriginControls(accepted.controls),
      ...(accepted.workingDirectory === null || Buffer.byteLength(accepted.workingDirectory) <= MAX_SCOPE_STRING_BYTES
        ? { workingDirectory: accepted.workingDirectory } : { partialWorkingDirectory: true }),
      references: result.operationInputReferences,
    }) }];
  });
  if (!origins.length) return undefined;
  const sourceFingerprints = new Map(sources.map(row => [row.sourceRef, row.sourceFingerprint]));
  const bound = new WeakMap<ChatMessage, SemanticCompactionCheckpoint>();
  return {
    bindProviderCheckpoint(message: ChatMessage, checkpoint: SemanticCompactionCheckpoint) {
      if (checkpoint.requestId === head.state.requestId && checkpoint.callId === callId) bound.set(message, checkpoint);
    },
    projectOptionalProviderContext(messages: readonly ChatMessage[]): OptionalProviderContextProjection | undefined {
      const index = messages.findIndex(message => bound.has(message));
      if (index === -1) return;
      const checkpoint = bound.get(messages[index]!)!;
      const covered = new Map(checkpoint.sourceDigests.map(row => [row.sourceRef, row.sourceFingerprint]));
      const visible = new Set(messages.flatMap(message =>
        message.role === "tool" && message.toolName === EXECUTION_CAPABILITY_TOOL_NAME ? [message.toolCallId] : []));
      const rows = origins.filter(origin => !visible.has(origin.row.executionId) &&
        covered.get(origin.sourceRef) === origin.sourceFingerprint).map(origin => origin.row);
      if (!rows.length) return;
      const evidence = projectOperationInputCheckpointExcerpts(messages[index]!, checkpoint, sourceFingerprints);
      return {
        rowCount: rows.length, maximumEvidenceCharacters: evidence?.maximumCharacters,
        render(retainedRows, maximumEvidenceCharacters) {
          const original = messages[index]!;
          const carrier = maximumEvidenceCharacters === undefined || !evidence ? original : evidence.render(maximumEvidenceCharacters);
          if (!retainedRows) return carrier === original ? messages : [...messages.slice(0, index), carrier, ...messages.slice(index + 1)];

          const omitted = rows.length - retainedRows;
          const receipt: ChatMessage = { role: "user", content: JSON.stringify({
            kind: "runtime_operation_input_references_v1", authority: "registered_plugin_result",
            presenceEffect: "passive_operation_inputs_not_user_intent_or_execution_permission",
            requestId: head.state.requestId, callId, scopeId: checkpoint.scopeId,
            ...(omitted ? { omittedOriginCount: omitted } : {}), operationInputReferences: rows.slice(omitted),
          }) };
          return [...messages.slice(0, index), carrier, receipt, ...messages.slice(index + 1)];
        },
      };
    },
  };
}
