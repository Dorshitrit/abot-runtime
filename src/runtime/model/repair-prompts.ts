import type { ChatMessage } from "../../model-gateway/types.js";
import { projectPromptCacheBoundary } from "./prompt-cache-boundary.js";

type RepairIssue = Readonly<{
  code: string;
  path: string;
  message: string;
}>;

export const STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS = 2;

export function buildStructuredModelRepairHint(
  params: Readonly<{
    repairAttempt: number;
    stage: string;
    issues: readonly RepairIssue[];
    repeatedInvalidOutput: boolean;
  }>,
): string {
  const issueLines = params.issues.map(
    (issue, index) =>
      `${index + 1}. ${issue.path}: ${issue.message} (${issue.code})`,
  );
  return [
    "Your last output was rejected. No role, capability, tool or ledger action ran.",
    "Fix that decision for the same assignment.",
    `Repair attempt: ${params.repairAttempt}.`,
    `Validation stage: ${params.stage}.`,
    ...(params.repeatedInvalidOutput
      ? [
          "Your last correction repeated the error. Change the listed fields.",
        ]
      : []),
    "Return only one complete corrected JSON object matching the schema.",
    "Skip explanations and apologies. Never invoke anything.",
    "Correct every listed issue:",
    ...(issueLines.length > 0
      ? issueLines
      : ["1. Rebuild the complete decision from the supplied schema."]),
    "For absent values, use null for required properties and omit a field only where the schema allows.",
  ].join("\n");
}

/** Bind the latest validator guidance to a fresh attempt, keeping the original turns intact. */
export function buildModelRepairAttemptMessages(
  originalMessages: readonly ChatMessage[],
  repairHint: string,
  promptCacheBoundaryBeforeMessage?: ChatMessage,
  repairReference?: string,
): ChatMessage[] {
  const repairMessage: ChatMessage = Object.freeze({ role: "system", content: repairHint });
  const messages = [...originalMessages];
  if (repairReference !== undefined) messages.push({ role: "user", content: repairReference });
  if (hasRetainedRepairCacheBoundary(originalMessages, promptCacheBoundaryBeforeMessage))
    return [...messages, repairMessage];
  const firstTurn = originalMessages.findIndex((message) => message.role !== "system");
  const endOfInstructions = firstTurn === -1 ? originalMessages.length : firstTurn;
  messages.splice(endOfInstructions, 0, repairMessage);
  return messages;
}

function hasRetainedRepairCacheBoundary(messages: readonly ChatMessage[], beforeMessage?: ChatMessage): boolean {
  return projectPromptCacheBoundary({ messages, beforeMessage }).promptCacheBoundaryBeforeMessageIndex !== undefined;
}
