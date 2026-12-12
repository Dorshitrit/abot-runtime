import type { SessionMessage } from "../types.js";

export const TURN_EXECUTION_RECEIPT_KIND = "runtime_turn_execution_receipt_v1" as const;
export const TURN_EXECUTION_RECEIPT_CAPABILITY_LIMIT = 24;

export type TurnExecutedCapability = Readonly<{
  capabilityId: string;
  succeeded: number;
  failed: number;
}>;

/** Which capabilities settled while one request was answered. Carries no inputs or results. */
export type TurnExecutionReceipt = Readonly<{
  kind: typeof TURN_EXECUTION_RECEIPT_KIND;
  requestId: string;
  capabilities: readonly TurnExecutedCapability[];
  omittedCapabilityCount: number;
}>;

export type SettledCapabilityOutcome = Readonly<{
  capabilityId: string;
  outcome: "succeeded" | "failed";
}>;

type ReceiptMessage = Pick<SessionMessage, "role" | "requestId" | "executionReceipt">;

export function createTurnExecutionReceipt(
  requestId: string,
  outcomes: readonly SettledCapabilityOutcome[],
): TurnExecutionReceipt | undefined {
  if (outcomes.length === 0) return undefined;
  const counts = new Map<string, { succeeded: number; failed: number }>();
  for (const { capabilityId, outcome } of outcomes) {
    const count = counts.get(capabilityId) ?? { succeeded: 0, failed: 0 };
    count[outcome] += 1;
    counts.set(capabilityId, count);
  }
  const capabilities = [...counts].map(([capabilityId, count]) =>
    Object.freeze({ capabilityId, ...count }));
  return Object.freeze({
    kind: TURN_EXECUTION_RECEIPT_KIND,
    requestId,
    capabilities: Object.freeze(capabilities.slice(0, TURN_EXECUTION_RECEIPT_CAPABILITY_LIMIT)),
    omittedCapabilityCount: Math.max(0, capabilities.length - TURN_EXECUTION_RECEIPT_CAPABILITY_LIMIT),
  });
}

/** A receipt counts only on the assistant message of the request that produced it. */
export function readTurnExecutionReceipt(message: ReceiptMessage): TurnExecutionReceipt | undefined {
  if (message.role !== "assistant") return undefined;
  const receipt = message.executionReceipt;
  if (!isTurnExecutionReceipt(receipt)) return undefined;
  if (receipt.requestId !== message.requestId) return undefined;
  return receipt;
}

/** Present a settled reply together with the fact that capabilities ran before it. */
export function projectExecutedTurnHistoryContent(
  message: ReceiptMessage & Pick<SessionMessage, "content">,
): string {
  const receipt = readTurnExecutionReceipt(message);
  if (!receipt) return message.content;
  return JSON.stringify({
    kind: "runtime_executed_turn_history_v1",
    authority: "prior_conversation",
    purpose: "show_that_this_earlier_reply_followed_runtime_capability_execution",
    requestId: receipt.requestId,
    assistantResponse: message.content,
    executedCapabilities: receipt.capabilities,
    omittedCapabilityCount: receipt.omittedCapabilityCount,
    presenceEffect:
      "passive_history_not_current_intent_work_authorization_or_current_completion_evidence",
  });
}

function isTurnExecutionReceipt(value: unknown): value is TurnExecutionReceipt {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  if (receipt.kind !== TURN_EXECUTION_RECEIPT_KIND) return false;
  if (typeof receipt.requestId !== "string" || receipt.requestId.trim().length === 0) return false;
  if (!isCapabilityCount(receipt.omittedCapabilityCount)) return false;
  if (!Array.isArray(receipt.capabilities) || receipt.capabilities.length === 0) return false;
  if (receipt.capabilities.length > TURN_EXECUTION_RECEIPT_CAPABILITY_LIMIT) return false;
  return receipt.capabilities.every(isTurnExecutedCapability);
}

function isTurnExecutedCapability(value: unknown): value is TurnExecutedCapability {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const capability = value as Record<string, unknown>;
  if (typeof capability.capabilityId !== "string" || capability.capabilityId.length === 0) return false;
  return isCapabilityCount(capability.succeeded) && isCapabilityCount(capability.failed);
}

function isCapabilityCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
