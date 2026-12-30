import { isDeepStrictEqual } from "node:util";
import { MODEL_STEPS, type ModelStep } from "../../shared/model-steps.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { projectRoleCallWorkResultLineage } from "../orchestration/role-calls/work-result-lineage.js";
import { workerReportContainsObservation } from "../orchestration/role-calls/worker-report-binding.js";
import { isRecord } from "../validation/strict-record.js";
import { projectCanonicalRequestToolResult, projectToolResultReceipt } from "./canonical-capability-result.js";
import { matchesExecutionAdapterResultView } from "./execution-result-window.js";
import { readBoundRequestToolResultsView } from "./request-tool-results-message-binding.js";
import { carryHandoffBinding, handoffBinding, type HandoffBinding } from "./super-handoff-binding.js";
import { readEvidencePacket, shareVisibleEvidence, type EvidenceCopy } from "./super-evidence-sharing.js";
import { visitDependencyObservations, visitDependencyReports } from "./super-observation-references.js";
import { readSuperWorkerCompactionSidecar } from "./super-worker-compaction-sidecar.js";
import { matchesWriteOrigin } from "./super-write-summary-references.js";
import type { HandoffRow } from "./super-result-handoff-copies.js";

type WorkerReturn = Readonly<{ head: RoleCallLedgerHead; caller: RoleCallFrame; result: RoleCallResult }>;
type Source = NonNullable<ReturnType<typeof visibleReceipts>>;
type Groups = Map<string, EvidenceCopy[]>;

function uniqueExecutions(rows: readonly unknown[]) {
  const byId = new Map<string, HandoffRow | undefined>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.executionId !== "string") continue;
    byId.set(row.executionId, byId.has(row.executionId) ? undefined : row);
  }
  return byId;
}

function visibleReceipts(messages: readonly ChatMessage[]) {
  const sources = messages.filter(message => readBoundRequestToolResultsView(message));
  if (sources.length !== 1) return;
  const source = sources[0]!;
  const view = readBoundRequestToolResultsView(source);
  if (!view || view.scope || source.role !== "user") return;
  const packet: unknown = JSON.parse(source.content);
  if (!isRecord(packet)) return;
  if (packet.kind !== "runtime_request_tool_results_v1" || packet.authority !== "reference_data") return;
  if (packet.sourceRevision !== view.sourceRevision || !Array.isArray(packet.results)) return;
  return { index: messages.indexOf(source), message: source, view, packet, receipts: uniqueExecutions(packet.results) };
}

function collect(
  groups: Groups, source: Source, binding: HandoffBinding, index: number,
  row: HandoffRow, address: HandoffRow, direct = false,
) {
  const id = row.executionId;
  if (typeof id !== "string" || row.outcome !== "succeeded" || row.assessment ||
      row.summaryProjection || row.supersededByExecutionIds) return;
  const receipt = source.receipts.get(id);
  const adapter = row.adapterResult;
  if (!receipt || !isRecord(adapter) || !isRecord(adapter.result)) return;
  const body = adapter.result;
  if (body.ok !== true || body.summary !== undefined || body.error !== undefined || body.contentReference !== undefined ||
      typeof body.content !== "string" || !body.content || body.content !== receipt.summary) return;
  const { head } = binding.batch;
  const op = head.state.capabilityExecutions.find(entry => entry.executionId === row.executionId);
  if (!op || op.status !== "settled" || op.outcome !== "succeeded") return;
  if (op.callId !== row.callId || op.invocationAttempt !== row.invocationAttempt) return;
  if (op.capabilityId !== row.capabilityId || op.receiptSource === "assessment" || op.assessment) return;
  if (op.exactResult?.kind !== "registered_tool_execution_result_v1") return;
  if (!matchesExecutionAdapterResultView(row.adapterResult, op.exactResult)) return;
  const expected = projectToolResultReceipt(projectCanonicalRequestToolResult(head, op), op);
  const enriched = receipt.appliedFileWrites !== undefined;
  if (enriched ? !direct || !matchesWriteOrigin(source.message, head, expected) : !isDeepStrictEqual(receipt, expected)) return;
  const scope = binding.batch;
  const copies = groups.get(id) ?? [];
  const anchor = copies[0];
  // Preserve the existing receipt address for direct reports. Enriched writes
  // keep the complete Worker output. All other ties follow final message order.
  if (!anchor) copies.push({
    scope, index: source.index, row: receipt, field: "summary", reference: "summaryReference",
    address: { kind: "runtime_request_tool_results_v1", executionId: id, field: "results[].summary" },
    preferred: direct && !enriched,
  });
  else if (direct && !enriched) copies[0] = { ...anchor, preferred: true };
  copies.push({ scope, index, row: body, field: "content", reference: "contentReference", address, preferred: enriched });
  groups.set(id, copies);
}

function verifiedReport(row: HandoffRow, binding: WorkerReturn) {
  const { head, caller, result } = binding;
  const receipt = result.receipt;
  if (receipt?.kind !== "work_result_v1" || receipt.callerCallId !== caller.callId) return;
  if (row.resultRef !== result.resultRef || row.callerCallId !== caller.callId || row.childCallId !== result.producerCallId) return;
  if (row.steeringVersion !== result.steeringVersion || !isDeepStrictEqual(row.workReceipt, receipt)) return;
  const lineage = projectRoleCallWorkResultLineage({ state: head.state, receipt });
  if (!lineage || !isDeepStrictEqual(row.workLineage, lineage)) return;
  const originals = JSON.parse(result.summary).evidence?.requestToolResults?.results;
  if (!Array.isArray(originals)) return;
  return { originals: uniqueExecutions(originals), ids: new Set(lineage.capabilityExecutionIds), revision: receipt.sourceRevision };
}

function collectChild(
  packet: HandoffRow, binding: HandoffBinding, source: Source, index: number, groups: Groups,
) {
  const { head, call, view } = binding.batch;
  if (view !== source.view || (call.roleId !== "supervisor" && call.roleId !== "planner") ||
      typeof packet.resultRef !== "string" || !isRecord(packet.evidence)) return;
  const owner = binding.owners.get(packet.resultRef);
  if (!owner || owner.compacted || owner.result.outcome !== "completed" || !owner.result.workerReportBinding) return;
  const result = owner.result;
  const report = verifiedReport(packet, { head, caller: call, result });
  if (!report) return;
  visitDependencyObservations(packet, binding, (row, address) => collect(groups, source, binding, index, row, address), result);
  const tools = packet.evidence.requestToolResults;
  if (index <= source.index || !isRecord(tools) || !Array.isArray(tools.results) ||
      tools.kind !== "runtime_request_tool_results_v1" || tools.authority !== "reference_data" ||
      tools.sourceRevision !== report.revision) return;
  for (const [id, row] of uniqueExecutions(tools.results)) {
    if (!row || !report.ids.has(id) || row.callId !== result.producerCallId) continue;
    const original = report.originals.get(id);
    if (!original || !workerReportContainsObservation(result, original) ||
        !isDeepStrictEqual(original.adapterResult, row.adapterResult)) continue;
    collect(groups, source, binding, index, row, {
      kind: "runtime_child_result", resultRef: result.resultRef, executionId: id,
      field: "evidence.requestToolResults.results[].adapterResult.result.content",
    }, true);
  }
}

/** Collect before rewriting so multiple paths to an execution cannot create
 * a reference chain. An unbound duplicate packet still makes an address ambiguous. */
export function projectBoundWorkerContent(messages: ChatMessage[], requestId: string, step?: ModelStep): ChatMessage[] {
  if (!messages.some(message => handoffBinding(message))) return messages;
  const source = visibleReceipts(messages);
  if (!source) return messages;
  const groups: Groups = new Map();
  const packets = new Map<number, HandoffRow>([[source.index, source.packet]]);
  const children = new Map<string, number>();
  const conflictingReceipts = new Set<string>();
  let assignments = 0;
  for (const [index, message] of messages.entries()) {
    if (index === source.index) continue;
    const packet = readEvidencePacket(message);
    if (!packet) continue;
    if (packet.kind === "runtime_request_tool_results_v1" && Array.isArray(packet.results)) {
      for (const row of packet.results)
        if (isRecord(row) && typeof row.executionId === "string" && row.summary !== undefined)
          conflictingReceipts.add(row.executionId);
      if (step !== MODEL_STEPS.WORKER_DECISION || packet.source !== "previous_worker") continue;
    } else if (packet.kind === "runtime_worker_assignment") assignments++;
    else if (packet.kind === "runtime_child_result" && typeof packet.resultRef === "string")
      children.set(packet.resultRef, (children.get(packet.resultRef) ?? 0) + 1);
    else continue;
    const binding = handoffBinding(message);
    if (!binding || binding.batch.head.state.requestId !== requestId ||
        binding.batch.head.revision !== source.view.sourceRevision) continue;
    packets.set(index, packet);
    if (packet.kind === "runtime_child_result") collectChild(packet, binding, source, index, groups);
    else if (step === MODEL_STEPS.WORKER_DECISION || step === MODEL_STEPS.CAPABILITY_CONTROLS) {
      const sidecar = readSuperWorkerCompactionSidecar(source.view);
      if (sidecar?.head !== binding.batch.head || sidecar.callId !== binding.batch.call.callId) continue;
      visitDependencyObservations(packet, binding, (row, address) => collect(groups, source, binding, index, row, address));
      visitDependencyReports(packet, binding, (row, address) => collect(groups, source, binding, index, row, address, true));
    }
  }
  const changed = new Set<number>();
  for (const [id, copies] of groups) {
    if (conflictingReceipts.has(id)) continue;
    if (copies.some(({ address }) => address.kind === "runtime_worker_assignment" ? assignments !== 1 :
      address.kind === "runtime_child_result" && children.get(String(address.ownerResultRef ?? address.resultRef)) !== 1)) continue;
    shareVisibleEvidence(copies.sort((a, b) => a.index - b.index), changed);
  }
  if (!changed.size) return messages;
  return messages.map((message, index) => {
    if (message.role !== "user" || !changed.has(index)) return message;
    return carryHandoffBinding(message, { ...message, content: JSON.stringify(packets.get(index)) });
  });
}
