import type { RoleCallLedgerHead } from "../orchestration/role-calls/contracts.js";
import type { RequestToolResult } from "./request-tool-results.js";
import { projectCanonicalRequestToolResult } from "./canonical-capability-result.js";
import { createCapabilityResultCompactionSource } from "./capability-result-compaction-source.js";
import { mapHandoffRows, type HandoffRow } from "./super-result-handoff-copies.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { processOutputReceipt } from "../orchestration/capability-adapters/process-output-receipt.js";
import { isRecord } from "../validation/strict-record.js";
import {
  bindRequestToolResultsMessage,
  readBoundRequestToolResultsView,
} from "./request-tool-results-message-binding.js";
import {
  readSuperWorkerCompactionSidecar,
  type SuperWorkerCompactionSidecar,
} from "./super-worker-compaction-sidecar.js";

function verifiedExecution(
  row: HandoffRow, original: RequestToolResult | undefined, fingerprint: string | undefined,
) {
  if (!original || original.callId !== row.callId || original.outcome !== row.outcome) return;
  if (original.capabilityId !== row.capabilityId || original.invocationAttempt !== row.invocationAttempt) return;
  if (!fingerprint || row.sourceFingerprint !== fingerprint) return;
  if (original.adapterResult?.status === "executed") return original.adapterResult;
}

function processFacts(execution: ReturnType<typeof verifiedExecution>) {
  if (execution?.kind !== "registered_tool_execution_result_v1") return;
  const facts = processOutputReceipt(execution.result);
  return facts && { ...facts, presentation: "compacted" };
}

/** Only for a bound prior Worker report. Reuse verified stream counts, never
 * the producer's task, its completion judgment or any original output text. */
export function projectPreviousProcessOutput(
  checkpoint: HandoffRow, head: RoleCallLedgerHead, producerCallId: string,
): HandoffRow {
  if (checkpoint.kind !== "runtime_semantic_compaction_checkpoint_v2" ||
      checkpoint.roleId !== "worker" || checkpoint.callId !== producerCallId) return checkpoint;
  return mapHandoffRows(checkpoint, "coveredResults", row => {
    if (row.callId !== producerCallId || typeof row.sourceFingerprint !== "string") return row;
    const execution = head.state.capabilityExecutions.find(item => item.executionId === row.executionId);
    if (!execution || execution.callId !== producerCallId || execution.status !== "settled" ||
        execution.exactResult?.kind !== "registered_tool_execution_result_v1") return row;
    // Restored receipts may have legacy fields covered by the stored fingerprint.
    // Only the whitelisted process receipt below can enter the provider view.
    const original = projectCanonicalRequestToolResult(head, execution, "storage");
    const source = createCapabilityResultCompactionSource(original);
    const facts = processFacts(verifiedExecution(row, original, source.sourceFingerprint));
    return facts ? { ...row, ...facts } : row;
  });
}

/** Return a packet only for verified compacted executions. Process facts
 * are optional and never determine whether the Worker has compacted output. */
export function projectWorkerCompactedResults(
  message: ChatMessage,
  owner: SuperWorkerCompactionSidecar,
): ChatMessage | undefined {
  const view = readBoundRequestToolResultsView(message);
  if (!view || message.role !== "user") return;
  const binding = readSuperWorkerCompactionSidecar(view);
  if (binding?.head !== owner.head || binding.callId !== owner.callId) return;
  if (!message.content.includes('"semanticCheckpoint":')) return;

  const packet = JSON.parse(message.content);
  const checkpoint = packet.semanticCheckpoint;
  if (checkpoint?.kind !== "runtime_semantic_compaction_checkpoint_v2" ||
      checkpoint.roleId !== "worker" || checkpoint.callId !== owner.callId) return;
  if (!Array.isArray(checkpoint.coveredResults) || !Array.isArray(checkpoint.coveredSources)) return;

  // The sidecar also lists live executions. Only sources covered by this
  // checkpoint can establish that their output was actually compacted.
  const sources = new Map(binding.sources.map(s => [s.sourceRef, s.sourceFingerprint]));
  const covered = new Map<string, string>();
  for (const source of checkpoint.coveredSources) {
    if (!isRecord(source) || typeof source.sourceRef !== "string") continue;
    const fingerprint = sources.get(source.sourceRef);
    if (fingerprint && source.sourceFingerprint === fingerprint) covered.set(source.sourceRef, fingerprint);
  }
  const originals = new Map(view.results.map(row => [row.executionId, row]));
  let verified = false;
  let changed = false;
  for (const row of checkpoint.coveredResults) {
    if (!isRecord(row) || row.callId !== owner.callId || typeof row.executionId !== "string") continue;
    const execution = verifiedExecution(row, originals.get(row.executionId), covered.get(row.executionId));
    if (!execution) continue;
    verified = true;
    const facts = processFacts(execution);
    if (!facts) continue;
    Object.assign(row, facts);
    changed = true;
  }
  if (!verified) return;
  if (!changed) return message;
  const { results, ...metadata } = packet;
  return bindRequestToolResultsMessage(view, JSON.stringify({
    ...metadata, resultsScope: "uncompacted_only",
    outputScope: "Compaction summarizes returned output.",
    results,
  }));
}
