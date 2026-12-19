import type { ChatMessage } from "../../../model-gateway/types.js";
import { projectAcceptedCapabilityAction } from "../../context/accepted-capability-action.js";
import { planHistoricalEvidence } from "../../context/semantic-compaction/checkpoint-message.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionSource } from "../../context/semantic-compaction/contracts.js";
import type { OptionalProviderContextProjection } from "../../model/context-compaction-contracts.js";
import type { CapabilityJsonObject } from "../../orchestration/capability-adapters/result.js";
import type { RoleCallLedgerHead, RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import { planRetainedIndexRows } from "./result-range-manifest.js";
import { projectOperationInputCheckpointExcerpts } from "./operation-input-checkpoint-excerpts.js";
import { bindRetainedCheckpointIndex, type RetainedResultIndex } from "./retained-checkpoint-index.js";
import { EXECUTION_CAPABILITY_TOOL_NAME } from "./capability-result-context.js";
import type { createRequestedSourceExcerpts } from "./requested-source-excerpts.js";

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
  retainedIndex?: RetainedResultIndex,
  requestedExcerpts?: ReturnType<typeof createRequestedSourceExcerpts>,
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
  const sourceFingerprints = new Map(sources.map(row => [row.sourceRef, row.sourceFingerprint]));
  const bound = new WeakMap<ChatMessage, SemanticCompactionCheckpoint>();
  function project(messages: readonly ChatMessage[], fixedBudget = false): OptionalProviderContextProjection | undefined {
    const index = messages.findIndex(message => bound.has(message));
    const catalogPosition = retainedIndex && !retainedIndex.passive ? messages.indexOf(retainedIndex.message) : -1;
    const catalog = catalogPosition >= 0 ? messages[catalogPosition] : undefined;
    // Raw records also compete for the window before the first compaction.
    if (index === -1) {
      const raw = catalog && planRetainedIndexRows(catalog);
      if (!raw) return;
      return { rowCount: raw.rowCount, render(count) {
        const view = [...messages];
        view[catalogPosition] = raw.render(count);
        return view;
      } };
    }
    const checkpoint = bound.get(messages[index]!)!;
    const covered = new Map(checkpoint.sourceDigests.map(row => [row.sourceRef, row.sourceFingerprint]));
    const visible = new Set(messages.flatMap(message =>
      message.role === "tool" && message.toolName === EXECUTION_CAPABILITY_TOOL_NAME ? [message.toolCallId] : []));
    const rows = origins.filter(origin => !visible.has(origin.row.executionId) &&
      covered.get(origin.sourceRef) === origin.sourceFingerprint).map(origin => origin.row);
    const summaryIndex = retainedIndex && bindRetainedCheckpointIndex(retainedIndex, checkpoint, sourceFingerprints, messages);
    const catalogRows = catalog && planRetainedIndexRows(catalog, summaryIndex?.message);
    const excerpts = requestedExcerpts?.(checkpoint, visible) ?? [];
    const { completed, findings } = checkpoint.continuation;
    const history = completed.length || findings.length ? planHistoricalEvidence(messages[index]!) : undefined;
    if (!rows.length && !summaryIndex && !catalogRows && !excerpts.length && !history) return;
    const evidence = rows.length ? projectOperationInputCheckpointExcerpts(messages[index]!, checkpoint, sourceFingerprints) : undefined;
    const referenceRowCount = rows.length + (catalogRows?.rowCount ?? 0);
    // Historical evidence uses the remaining space after exact references and requested excerpts.
    const historyStart = referenceRowCount + excerpts.length;
    return {
      rowCount: historyStart + (history?.rowCount ?? 0), maximumEvidenceCharacters: evidence?.maximumCharacters,
      render(admitted, maximumEvidenceCharacters) {
        const retainedRows = Math.min(admitted, rows.length);
        const excerptCount = Math.min(excerpts.length, Math.max(0, admitted - referenceRowCount));
        const original = messages[index]!;
        let carrier = maximumEvidenceCharacters === undefined || !evidence ? original : evidence.render(maximumEvidenceCharacters);
        // Fixed-cost measurement removes this exact carrier by identity and counts the displayed index.
        if (summaryIndex && !fixedBudget) carrier = summaryIndex.projectCarrier(carrier);
        if (history) carrier = history.render(carrier, Math.max(0, admitted - historyStart));
        if (!summaryIndex && !catalogRows && !retainedRows && !excerptCount && carrier === original) return messages;
        const view = [...messages];
        view[index] = carrier;
        if (catalogRows) view[catalogPosition] = catalogRows.render(Math.min(admitted - retainedRows, catalogRows.rowCount));
        if (summaryIndex && retainedIndex?.passive) view.push(summaryIndex.message);
        if (excerptCount) view.splice(index + 1, 0, { role: "user", content: JSON.stringify({
          kind: "runtime_requested_source_excerpts_v1", authority: "settled_tool_results",
          purpose: "Verbatim excerpts from covered results matching labels in the active request. Other details may be omitted.",
          presenceEffect: "passive_tool_evidence_not_user_intent", excerpts: excerpts.slice(0, excerptCount),
        }) });
        if (!retainedRows) return view;
        const omitted = rows.length - retainedRows;
        const receipt: ChatMessage = { role: "user", content: JSON.stringify({
          kind: "runtime_operation_input_references_v1", authority: "registered_plugin_result",
          presenceEffect: "passive_operation_inputs_not_user_intent_or_execution_permission",
          requestId: head.state.requestId, callId, scopeId: checkpoint.scopeId,
          ...(omitted ? { omittedOriginCount: omitted } : {}), operationInputReferences: rows.slice(omitted),
        }) };
        view.splice(index + 1, 0, receipt);
        return view;
      },
    };
  }
  return {
    bindProviderCheckpoint(message: ChatMessage, checkpoint: SemanticCompactionCheckpoint) {
      if (checkpoint.requestId === head.state.requestId && checkpoint.callId === callId) bound.set(message, checkpoint);
    },
    projectOptionalProviderContext: (messages: readonly ChatMessage[]) => project(messages),
    projectFixedCheckpointEvidence(messages: readonly ChatMessage[]) {
      const projection = project(messages, true);
      return projection?.render(projection.rowCount) ?? messages;
    },
  };
}
