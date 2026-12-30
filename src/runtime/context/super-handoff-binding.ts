import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import type { RequestToolResultsView } from "./request-tool-results.js";
import { isRecord } from "../validation/strict-record.js";
import type { HandoffRow as Row } from "./super-result-handoff-copies.js";

export type StoredCheckpointMatcher = (checkpoint: Row) => boolean;

type Owner = Readonly<{ result: RoleCallResult; compacted: boolean }>;
type Batch = Readonly<{
  head: RoleCallLedgerHead;
  call: RoleCallFrame;
  matchesStoredCheckpoint: StoredCheckpointMatcher | undefined;
  view: RequestToolResultsView | undefined;
}>;
export type HandoffBinding = Readonly<{ batch: Batch; owners: ReadonlyMap<string, Owner>; content: string }>;
const bindings = new WeakMap<ChatMessage, HandoffBinding>();

/** Mint authority only while the original ledger summaries are still intact.
 * The final assignment can later be split, or enriched with write paths. */
export function createHandoffBindings(
  head: RoleCallLedgerHead, call: RoleCallFrame, matchesStoredCheckpoint?: StoredCheckpointMatcher,
  view?: RequestToolResultsView,
) {
  if ((call.roleId !== "worker" && call.roleId !== "planner" && call.roleId !== "supervisor") ||
      head.state.phase !== "running" || head.state.activeCallId !== call.callId ||
      call.status !== "active" || !head.state.calls.includes(call)) return;
  const batch = { head, call, matchesStoredCheckpoint, view };
  const verified = new Map<number, Map<string, Owner>>();
  return {
    record(index: number, result: RoleCallResult, compacted: boolean) {
      if (result.roleId !== "worker") return;
      const owners = verified.get(index) ?? new Map<string, Owner>();
      owners.set(result.resultRef, { result, compacted });
      verified.set(index, owners);
    },
    bind(index: number, message: ChatMessage) {
      const owners = verified.get(index);
      if (owners) bindings.set(message, { batch, owners, content: message.content });
      return message;
    },
  };
}

export function handoffBinding(message: ChatMessage) {
  const binding = bindings.get(message);
  if (binding && message.role === "user" && binding.content === message.content) return binding;
}

/** Only carry identity across runtime projections that preserve the identity of a handoff. */
export function carryHandoffBinding(original: ChatMessage, next: ChatMessage): ChatMessage {
  const binding = handoffBinding(original);
  if (binding) bindings.set(next, { ...binding, content: next.content });
  return next;
}

export function isBoundCheckpointOwner(binding: HandoffBinding, row: Row, child: boolean): boolean {
  if (typeof row.resultRef !== "string") return false;
  const owner = binding.owners.get(row.resultRef);
  if (!owner || owner.result.outcome !== "completed" || owner.result.producerCallId !== (child ? row.childCallId : row.producerCallId)) return false;
  if (owner.compacted) return !child && isRecord(row.summaryProjection) &&
    row.summaryProjection.kind === "compacted_result_handoff";
  return row.summaryProjection === undefined && !!owner.result.workerReportBinding && isRecord(row.evidence);
}
