import type { SessionMessage } from "../types.js";
import { readTurnExecutionReceipt } from "./turn-execution-receipt.js";

export const EXECUTION_TOOL_OBSERVATION_KIND =
  "runtime_execution_tool_observation_v1" as const;
export const SUPERVISOR_TOOL_OBSERVATION_KIND =
  "runtime_supervisor_tool_observation_v1" as const;
type ObservationKind = typeof EXECUTION_TOOL_OBSERVATION_KIND | typeof SUPERVISOR_TOOL_OBSERVATION_KIND;

export type ExecutionToolObservation = Readonly<{
  kind: ObservationKind;
  requestId: string;
  results: readonly unknown[];
}>;

export function serializeToolObservation(kind: ObservationKind, requestId: string, results: readonly unknown[]): string {
  return JSON.stringify({ kind, requestId, results });
}

export function readExecutionToolObservation(
  message: Pick<SessionMessage, "requestId" | "observationContent"> | SessionMessage,
  kind: ObservationKind = EXECUTION_TOOL_OBSERVATION_KIND,
): ExecutionToolObservation | undefined {
  if (typeof message.requestId !== "string") return undefined;
  if (message.requestId.trim().length === 0) return undefined;
  if (!message.observationContent) return undefined;
  if (kind === SUPERVISOR_TOOL_OBSERVATION_KIND &&
      (!("role" in message) || !readTurnExecutionReceipt(message))) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(message.observationContent);
  } catch {
    return undefined;
  }
  if (!isBoundExecutionToolObservation(decoded, message.requestId, kind)) return undefined;
  return Object.freeze({
    kind,
    requestId: decoded.requestId,
    results: Object.freeze([...decoded.results]),
  });
}

export function projectExecutionHistoryContent(
  message: SessionMessage,
  projectResult?: (result: unknown) => unknown,
  kind: ObservationKind = EXECUTION_TOOL_OBSERVATION_KIND,
): string {
  if (message.role !== "assistant") return message.content;
  const observation = readExecutionToolObservation(message, kind);
  if (!observation) return message.content;
  return JSON.stringify({
    kind: "runtime_execution_history_turn_v1",
    authority: "prior_conversation",
    purpose: "reuse_previously_collected_tool_results_for_follow_up",
    requestId: observation.requestId,
    assistantResponse: message.content,
    toolObservation: projectResult
      ? { ...observation, results: observation.results.map(projectResult) }
      : observation,
    presenceEffect:
      "passive_history_not_current_intent_work_authorization_or_current_completion_evidence",
  });
}

function isBoundExecutionToolObservation(
  value: unknown,
  requestId: string,
  kind: ObservationKind,
): value is ExecutionToolObservation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const observation = value as Record<string, unknown>;
  if (observation.kind !== kind) return false;
  if (observation.requestId !== requestId) return false;
  if (!Array.isArray(observation.results)) return false;
  if (!observation.results.length) return false;
  return kind !== SUPERVISOR_TOOL_OBSERVATION_KIND || observation.results.every(isSupervisorReceipt);
}

// Stored history may come from an imported session. Only cross-role receipts belong here.
const receiptFields = new Set([
  "executionId", "callId", "invocationAttempt", "capabilityId", "declaredEffect", "outcome", "references", "summary",
]);

function isSupervisorReceipt(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).every(key => receiptFields.has(key)) &&
    typeof row.executionId === "string" && typeof row.callId === "string" &&
    typeof row.capabilityId === "string" && Number.isSafeInteger(row.invocationAttempt) &&
    (row.outcome === "succeeded" || row.outcome === "failed") && typeof row.summary === "string" &&
    (row.declaredEffect === undefined || typeof row.declaredEffect === "string") &&
    (row.references === undefined || (Array.isArray(row.references) && row.references.every(ref =>
      ref?.kind === "tool_target" && typeof ref.target === "string" && Object.keys(ref).length === 2)));
}
