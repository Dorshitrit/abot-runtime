import type { ChatMessage, ChatTextMessage } from "../../model-gateway/types.js";
import { carryHandoffBinding, handoffBinding } from "./super-handoff-binding.js";
import type { RoleCallFrame } from "../orchestration/role-calls/contracts.js";
import { isRecord } from "../validation/strict-record.js";
import { REQUEST_TOOL_RESULTS_MESSAGE_KIND } from "./request-tool-results.js";
import { bindRequestToolResultsMessage, readBoundRequestToolResultsView } from "./request-tool-results-message-binding.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import type { SuperWorkerCompactionSidecar } from "./super-worker-compaction-sidecar.js";
import { projectWorkerCompactedResults } from "./super-worker-process-output.js";

export const WORKER_COMPACTED_OUTPUT_GUIDANCE =
  "For missing details, target the specific evidence. Repeating the same broad read may produce the same summary.";

// Reproject from the original instructions if a later candidate has different coverage.
const originalWorkerInstructions = new WeakMap<ChatTextMessage, ChatTextMessage>();

// The split packet has no recipient field. Preserve that identity without
// conferring the current Worker's request-tool-results or media authority.
const previousWorkerRecipients = new WeakMap<ChatMessage, RoleCallFrame>();

export function isPreviousWorkerEvidenceFor(message: ChatMessage, call: RoleCallFrame): boolean {
  return previousWorkerRecipients.get(message) === call;
}

/** Only the final, admitted Worker decision view changes. Never reopen a report
 * or a checkpoint to populate this view. */
export function projectWorkerDecisionEvidence(
  messages: readonly ChatMessage[], call: RoleCallFrame, owner?: SuperWorkerCompactionSidecar,
): readonly ChatMessage[] {
  if (call.roleId !== "worker") return messages;
  const decisions = splitPreviousWorkerEvidence(messages, call);
  if (!owner || owner.callId !== call.callId) return decisions;
  let hasCompactedOutput = false;
  const projected = decisions.map(message => {
    const packet = projectWorkerCompactedResults(message, owner);
    if (!packet) return message;
    hasCompactedOutput = true;
    return packet;
  });
  const system = projected[0];
  if (system?.role !== "system") return projected;
  const original = originalWorkerInstructions.get(system) ?? system;
  if (hasCompactedOutput) {
    const guided = { ...original, content: original.content + "\n" + WORKER_COMPACTED_OUTPUT_GUIDANCE };
    originalWorkerInstructions.set(guided, original);
    projected[0] = guided;
  } else projected[0] = original;
  return projected;
}

function splitPreviousWorkerEvidence(
  messages: readonly ChatMessage[], call: RoleCallFrame,
): readonly ChatMessage[] {
  if (!call.dependencyResultRefs.length) return messages;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user") continue;
    const carrier = readWorkerDependencyCarrier(message);
    if (carrier?.record.kind !== "runtime_worker_assignment") continue;
    const { dependencyResults, ...assignment } = carrier.record;
    if (assignment.callId !== call.callId || assignment.invocationAttempt !== call.activationCount) continue;
    if (!Array.isArray(dependencyResults)) continue;
    const packets = dependencyResults.map(row =>
      previousWorkerEvidence(row, call) ?? priorPlanAttempt(row, call, message),
    );
    const previous = packets.filter(packet => packet !== undefined);
    if (!previous.length) return messages;
    if (!carrier.prefix && assignment.parentCallId === call.parentCallId && assignment.depth === call.depth) {
      for (const packet of previous) {
        previousWorkerRecipients.set(packet, call);
        carryHandoffBinding(message, packet);
      }
    }
    const retained = dependencyResults.filter((_, i) => !packets[i]);
    if (retained.length) assignment.dependencyResults = retained;
    return [
      ...messages.slice(0, index),
      carryHandoffBinding(message, { ...message, content: JSON.stringify(assignment) }),
      ...previous,
      ...messages.slice(index + 1).map(next => labelCurrentWorker(next, call.callId)),
    ];
  }
  return messages;
}

/** A failed planned Worker may leave partial effects without producing a
 * report. Keep its reason and attempts together as history, outside the
 * current assignment. Never reconstruct or reclassify a compacted source. */
function priorPlanAttempt(row: unknown, call: RoleCallFrame, message: ChatMessage): ChatMessage | undefined {
  if (!isRecord(row) || row.roleId !== "worker" || row.outcome !== "failed" ||
      typeof row.resultRef !== "string" || !call.dependencyResultRefs.includes(row.resultRef) ||
      !Array.isArray(row.observations) || !row.observations.length ||
      row.summaryProjection !== undefined || row.semanticCheckpoints !== undefined ||
      row.inheritedReportEvidence !== undefined || row.evidence !== undefined) return;
  const binding = handoffBinding(message);
  if (!binding || binding.batch.call !== call) return;
  const owner = binding.owners.get(row.resultRef);
  if (!owner || owner.compacted || owner.result.outcome !== "failed" ||
      owner.result.producerCallId !== row.producerCallId || owner.result.summary !== row.summary) return;
  const { state } = binding.batch.head;
  if (call.parentCallId !== state.rootCallId || !state.plans.some(plan =>
    plan.definition.plannerCallId === state.rootCallId &&
    plan.itemStates.some(item => item.childCallId === row.producerCallId && item.status === "blocked")
  )) return;
  return Object.freeze({
    role: "user",
    content: JSON.stringify({
      source: "previous_worker", authority: "reference_data",
      meaning: "Past attempt. Keep confirmed effects. Use the current assignment for the target.",
      dependencyResults: [row],
    }),
  });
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
