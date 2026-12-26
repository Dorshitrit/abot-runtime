import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallFrame } from "../orchestration/role-calls/contracts.js";
import { isRecord } from "../validation/strict-record.js";
import { REQUEST_TOOL_RESULTS_MESSAGE_KIND } from "./request-tool-results.js";
import { bindRequestToolResultsMessage, readBoundRequestToolResultsView } from "./request-tool-results-message-binding.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";

// The split packet has no recipient field. Preserve that identity without
// conferring the current Worker's request-tool-results or media authority.
const previousWorkerRecipients = new WeakMap<ChatMessage, RoleCallFrame>();

export function isPreviousWorkerEvidenceFor(message: ChatMessage, call: RoleCallFrame): boolean {
  return previousWorkerRecipients.get(message) === call;
}

/** Only the final, admitted Worker decision view changes. Never reopen a report
 * or a checkpoint to populate this view. */
export function projectWorkerDecisionEvidence(
  messages: readonly ChatMessage[], call: RoleCallFrame,
): readonly ChatMessage[] {
  if (call.roleId !== "worker" || !call.dependencyResultRefs.length) return messages;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user") continue;
    const carrier = readWorkerDependencyCarrier(message);
    if (carrier?.record.kind !== "runtime_worker_assignment") continue;
    const { dependencyResults, ...assignment } = carrier.record;
    if (assignment.callId !== call.callId || assignment.invocationAttempt !== call.activationCount) continue;
    if (!Array.isArray(dependencyResults)) continue;
    const packets = dependencyResults.map(row => previousWorkerEvidence(row, call));
    const previous = packets.filter(packet => packet !== undefined);
    if (!previous.length) return messages;
    if (!carrier.prefix && assignment.parentCallId === call.parentCallId && assignment.depth === call.depth)
      for (const packet of previous) previousWorkerRecipients.set(packet, call);
    const retained = dependencyResults.filter((_, i) => !packets[i]);
    if (retained.length) assignment.dependencyResults = retained;
    return [
      ...messages.slice(0, index),
      { ...message, content: JSON.stringify(assignment) },
      ...previous,
      ...messages.slice(index + 1).map(next => labelCurrentWorker(next, call.callId)),
    ];
  }
  return messages;
}

function previousWorkerEvidence(row: unknown, call: RoleCallFrame): ChatMessage | undefined {
  if (!isRecord(row) || row.roleId !== "worker" || !isRecord(row.evidence)) return;
  if (typeof row.resultRef !== "string" || !call.dependencyResultRefs.includes(row.resultRef)) return;
  const { requestToolResults, ...evidence } = row.evidence;
  if (!isRecord(requestToolResults) || requestToolResults.kind !== REQUEST_TOOL_RESULTS_MESSAGE_KIND) return;
  const packet = {
    source: "previous_worker",
    dependencyResults: [{ ...row, evidence }],
    ...requestToolResults,
  };
  return Object.freeze({ role: "user", content: JSON.stringify(packet) });
}

function labelCurrentWorker(message: ChatMessage, callId: string): ChatMessage {
  const view = readBoundRequestToolResultsView(message);
  // A request-wide view can also include summaries from other calls.
  if (view?.scope?.callId !== callId) return message;
  return bindRequestToolResultsMessage(view, JSON.stringify({
    source: "current_worker", ...JSON.parse(message.content),
  }));
}
