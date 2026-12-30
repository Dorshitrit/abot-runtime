import { isDeepStrictEqual } from "node:util";
import type { ChatMessage } from "../../model-gateway/types.js";
import { isRecord } from "../validation/strict-record.js";
import type { HandoffRow as Row } from "./super-result-handoff-copies.js";
import { carryHandoffBinding, handoffBinding, isBoundCheckpointOwner } from "./super-handoff-binding.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import { readEvidencePacket, shareVisibleEvidence } from "./super-evidence-sharing.js";

type Binding = NonNullable<ReturnType<typeof handoffBinding>>;
type Root = { row: Row; packet: Row; binding?: Binding; child: boolean };
type Copy = { index: number; owner: string; row: Row; checkpoint: Row; binding: Binding };
type Roots = Map<string, Root | undefined>;

function children(row: Row): Row[] {
  const dependencies = isRecord(row.evidence) && row.evidence.dependencyResults;
  return Array.isArray(dependencies) ? dependencies.filter(isRecord) : [];
}

function candidate(row: Row, owner: string, index: number, binding: Binding): Copy | undefined {
  if (row.roleId !== "worker" || row.outcome !== "completed" || typeof row.resultRef !== "string" ||
      row.semanticCheckpointReference !== undefined) return;
  const checkpoints = row.semanticCheckpoints;
  if (!Array.isArray(checkpoints) || checkpoints.length !== 1 || !isRecord(checkpoints[0])) return;
  const checkpoint = checkpoints[0];
  if (checkpoint.kind !== "runtime_semantic_compaction_checkpoint_v2" || checkpoint.roleId !== "worker" ||
      checkpoint.requestId !== binding.batch.head.state.requestId || checkpoint.callId !== row.producerCallId ||
      typeof checkpoint.scopeId !== "string" || !Number.isSafeInteger(checkpoint.sourceRevision)) return;
  return { index, owner, row, checkpoint, binding };
}

function boundDependency(copy: Copy, roots: Roots) {
  const { owner, row, binding } = copy;
  const root = roots.get(owner);
  if (!root || root.binding !== binding || !isBoundCheckpointOwner(binding, root.row, root.child)) return false;
  if (owner === row.resultRef) return root.row === row;
  const parent = binding.owners.get(owner)!;
  if (parent.compacted || children(root.row).filter(r => r.resultRef === row.resultRef).length !== 1) return false;
  if (row.summaryProjection !== undefined) {
    const direct = roots.get(String(row.resultRef));
    const projected = row.summaryProjection;
    const source = direct?.row.summaryProjection;
    return direct?.binding?.batch === binding.batch && direct.row.producerCallId === row.producerCallId &&
      isRecord(projected) && projected.kind === "semantic_checkpoint" &&
      isRecord(source) && source.kind === "compacted_result_handoff" &&
      direct.binding.owners.get(String(row.resultRef))?.compacted === true && typeof projected.sourceRef === "string" &&
      source.sourceRef === projected.sourceRef && source.sourceFingerprint === projected.sourceFingerprint;
  }
  const ref = parent.result.workerReportBinding?.dependencies.find(d => d.resultRef === row.resultRef);
  return !!ref && ref.producerCallId === row.producerCallId &&
    isDeepStrictEqual(row.summaryReference, { kind: "worker_result_summary", ...ref });
}

// A checkpoint may already point to a compacted summary or to an earlier
// Worker's covered sources. Never change those fields or depend on a hidden row.
function visibleDigests(checkpoint: Row, roots: Roots, binding: Binding): boolean {
  if (!Array.isArray(checkpoint.sourceDigests)) return false;
  return checkpoint.sourceDigests.every((entry: unknown) => {
    if (!isRecord(entry)) return false;
    const ref = entry.digestReference;
    if (ref === undefined) return typeof entry.digest === "string";
    if (!isRecord(ref) || typeof ref.resultRef !== "string") return false;
    const source = roots.get(ref.resultRef);
    if (source?.binding?.batch !== binding.batch) return false;
    const { row, packet } = source;
    if (ref.field === "summary") return source.binding.owners.get(ref.resultRef)?.compacted === true &&
      typeof row.summary === "string" && isRecord(row.summaryProjection) && row.summaryProjection.kind === "compacted_result_handoff" &&
      row.summaryProjection.sourceRef === entry.sourceRef && row.summaryProjection.sourceFingerprint === entry.sourceFingerprint;
    if (binding.batch.call.roleId === "worker"
      ? ref.field !== "coveredSources" || ref.scopeId !== checkpoint.scopeId
      : ref.field !== "evidence.requestToolResults.semanticCheckpoint.coveredSources") return false;
    if (!isBoundCheckpointOwner(source.binding, row, source.child)) return false;
    const tools = packet.source === "previous_worker" ? packet : isRecord(row.evidence) && row.evidence.requestToolResults;
    const body = isRecord(tools) && tools.semanticCheckpoint;
    if (!isRecord(body) || body.scopeId !== checkpoint.scopeId || body.checkpointSourceRevision !== checkpoint.sourceRevision ||
        !Array.isArray(body.coveredSources)) return false;
    return body.coveredSources.filter((d: unknown) => isRecord(d) && typeof d.digest === "string" &&
      d.sourceRef === entry.sourceRef && d.sourceFingerprint === entry.sourceFingerprint).length === 1;
  });
}

function replaceCopies(copies: Copy[], roots: Roots, changed: Set<number>) {
  const target = copies.at(-1);
  if (!target || copies.length < 2) return;
  const { checkpoint, binding } = target;
  if (!copies.every(copy => boundDependency(copy, roots))) return;
  if (copies.some(copy => copy.row.summaryProjection !== undefined) &&
      (binding.batch.call.roleId !== "worker" || !binding.batch.matchesStoredCheckpoint?.(checkpoint))) return;
  if (!visibleDigests(checkpoint, roots, binding)) return;
  shareVisibleEvidence(copies.map(copy => ({
    scope: copy.binding.batch, index: copy.index, row: copy.row,
    field: "semanticCheckpoints", reference: "semanticCheckpointReference",
    address: { ownerResultRef: copy.owner, resultRef: copy.row.resultRef,
      scopeId: copy.checkpoint.scopeId, sourceRevision: copy.checkpoint.sourceRevision },
  })), changed);
}

/** Resolve each group once in final wire order, including rows inside one
 * assignment. Only the last complete copy can be the target. */
export function projectBoundCheckpoints(rendered: ChatMessage[], requestId: string): ChatMessage[] {
  if (!rendered.some(message => handoffBinding(message) && message.content.includes('"semanticCheckpoints"'))) return rendered;
  const packets = new Map<number, Row>();
  const roots: Roots = new Map();
  const groups = new Map<string, Copy[]>();
  for (const [index, message] of rendered.entries()) {
    const plain = readEvidencePacket(message);
    const packet = plain ?? readWorkerDependencyCarrier(message)?.record;
    if (!packet) continue;
    const child = packet.kind === "runtime_child_result";
    // Other carriers, including prefixed payloads, can shadow an address but
    // must never authorize an edit or lose their envelope.
    const eligible = plain && (child || packet.kind === "runtime_worker_assignment" ||
      packet.kind === "runtime_worker_capability_execution_assignment" ||
      (packet.kind === "runtime_request_tool_results_v1" && packet.source === "previous_worker"));
    const binding = eligible ? handoffBinding(message) : undefined;
    const rows = child ? [packet] : packet.dependencyResults;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row) || typeof row.resultRef !== "string") continue;
      const owner = row.resultRef;
      // Even an unbound lookalike can make the address ambiguous.
      roots.set(owner, roots.has(owner) ? undefined : { row, packet, child, binding });
      if (!binding?.batch.matchesStoredCheckpoint || binding.batch.call.roleId === "supervisor" ||
          binding.batch.head.state.requestId !== requestId) continue;
      packets.set(index, packet);
      for (const dep of [row, ...children(row)]) {
        const copy = candidate(dep, owner, index, binding);
        if (!copy) continue;
        const key = JSON.stringify([dep.resultRef, dep.producerCallId, copy.checkpoint.scopeId, copy.checkpoint.sourceRevision]);
        const group = groups.get(key) ?? [];
        group.push(copy);
        groups.set(key, group);
      }
    }
  }
  const changed = new Set<number>();
  for (const copies of groups.values()) replaceCopies(copies, roots, changed);
  if (!changed.size) return rendered;
  return rendered.map((message, i) => message.role === "user" && changed.has(i)
    ? carryHandoffBinding(message, { ...message, content: JSON.stringify(packets.get(i)) }) : message);
}
