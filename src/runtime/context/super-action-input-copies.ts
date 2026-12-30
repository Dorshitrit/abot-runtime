import { isDeepStrictEqual } from "node:util";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportContainsObservation } from "../orchestration/role-calls/worker-report-binding.js";
import { isRecord } from "../validation/strict-record.js";
import { bindRequestToolResultsMessage, readBoundRequestToolResultsView } from "./request-tool-results-message-binding.js";
import { readSuperWorkerCompactionSidecar } from "./super-worker-compaction-sidecar.js";

type Row = Record<string, unknown>;
type VisibleAction = Readonly<{
  executionId: string;
  capabilityId: string;
  invocationAttempt: number;
  action: Row;
  controls: Row;
}>;

function visibleAction(row: unknown, callId: string, owns: (row: Row) => boolean): VisibleAction | undefined {
  if (!isRecord(row) || row.callId !== callId || row.summaryProjection !== undefined) return;
  const { executionId, capabilityId, invocationAttempt, acceptedAction: action, adapterResult } = row;
  if (typeof executionId !== "string" || typeof capabilityId !== "string" || typeof invocationAttempt !== "number") return;
  if (!isRecord(adapterResult) || adapterResult.status !== "executed" || !isRecord(action)) return;
  if (action.executionId !== executionId || action.capabilityId !== capabilityId) return;
  if (!isRecord(action.controls) || action.unchangedControlsFrom !== undefined || !owns(row)) return;
  return { executionId, capabilityId, invocationAttempt, action, controls: action.controls };
}

/** A reference means equality of the named fields only. It never represents an outcome. */
function referenceUnchangedControls(current: VisibleAction, original: VisibleAction): Row | undefined {
  if (original.invocationAttempt >= current.invocationAttempt || original.executionId === current.executionId) return;
  const fields: string[] = [];
  const changed = Object.entries(current.controls).filter(([key, value]) => {
    if (!Object.hasOwn(original.controls, key) || !isDeepStrictEqual(value, original.controls[key])) return true;
    fields.push(key);
    return false;
  });
  if (!fields.length) return;
  const reduced = {
    ...current.action,
    controls: Object.fromEntries(changed),
    unchangedControlsFrom: { executionId: original.executionId, fields },
  };
  return JSON.stringify(reduced).length < JSON.stringify(current.action).length ? reduced : undefined;
}

/** Index only full failed attempts still visible in this packet. A success never points to another reference. */
export function referenceRepeatedActionInputs(packet: Row, callId: string, owns: (row: Row) => boolean): Row {
  const rows = packet.results;
  if (!Array.isArray(rows) || rows.length < 2) return packet;
  if (!rows.some(row => isRecord(row) && row.callId === callId && row.outcome === "failed")) return packet;
  const failures = new Map<string, VisibleAction>();
  let projected: unknown[] | undefined;
  for (const [index, row] of rows.entries()) {
    const current = visibleAction(row, callId, owns);
    if (!current) continue;
    if (row.outcome === "failed") {
      failures.set(current.capabilityId, current);
      continue;
    }
    const original = failures.get(current.capabilityId);
    if (row.outcome !== "succeeded" || !original) continue;
    const reduced = referenceUnchangedControls(current, original);
    if (!reduced) continue;
    projected ??= [...rows];
    projected[index] = { ...row, acceptedAction: reduced };
  }
  return projected ? { ...packet, results: projected } : packet;
}

/** The original bound view stays intact for repairs, approval, handoff and compaction. */
export function projectWorkerActionCopies(message: ChatMessage, head: RoleCallLedgerHead, callId: string): ChatMessage {
  if (message.role !== "user") return message;
  const view = readBoundRequestToolResultsView(message);
  if (!view || view.results.length < 2) return message;
  const sidecar = readSuperWorkerCompactionSidecar(view);
  if (sidecar?.head !== head || sidecar.callId !== callId) return message;
  if (!view.results.some(row => row.callId === callId && row.outcome === "failed")) return message;
  const original = new Map(view.results.map(row => [row.executionId, row]));
  const packet: Row = JSON.parse(message.content);
  const projected = referenceRepeatedActionInputs(packet, callId, row =>
    typeof row.executionId === "string" && isDeepStrictEqual(row, original.get(row.executionId)));
  return projected === packet ? message : bindRequestToolResultsMessage(view, JSON.stringify(projected));
}

/** Only an intact Worker report can authenticate the action pair for its parent. */
export function projectChildActionCopies(evidence: Row, result: RoleCallResult): Row {
  const packet = evidence.requestToolResults;
  if (!isRecord(packet)) return evidence;
  const projected = referenceRepeatedActionInputs(packet, result.producerCallId, row => workerReportContainsObservation(result, row));
  return projected === packet ? evidence : { ...evidence, requestToolResults: projected };
}
