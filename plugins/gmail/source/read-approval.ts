import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { acceptHomeReadApproval, saveReadApproval, useReadApproval } from "../account/read-approvals.cjs";
import { GmailDecisionError, scopeLabel, type GmailChallenge } from "./gmail-elicitation.js";
import { isRecord } from "./gmail-read-errors.js";

export type ReviewRecord = GmailChallenge & {
  channel: "chat" | "home"; operation: "search_threads" | "get_thread";
  args: Record<string, unknown>; target: string; round: number; owner?: string; progress?: unknown;
};
const unavailable = () => new GmailDecisionError("decision_unavailable");
function storageFailure(error: unknown): never {
  if (error instanceof Error && error.message === "gmail_approval_unavailable") throw unavailable();
  if (error instanceof Error && error.message === "gmail_approval_limit") throw new GmailDecisionError("decision_limit");
  throw error;
}
const refPattern = /^(chat|home):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/u;

export function isReviewRecord(value: unknown): value is ReviewRecord {
  if (!isRecord(value) || !isRecord(value.prompt) || !isRecord(value.args)) return false;
  const { prompt } = value;
  return (value.channel === "home" || (value.channel === "chat" && typeof value.owner === "string" && !!value.owner)) &&
    (value.operation === "search_threads" || value.operation === "get_thread") && typeof value.target === "string" &&
    typeof value.round === "number" && Number.isInteger(value.round) && value.round >= 1 && value.round <= 3 &&
    typeof value.requestState === "string" && !!value.requestState && typeof prompt.title === "string" &&
    typeof prompt.message === "string" && Array.isArray(prompt.options) && prompt.options.every(option =>
      isRecord(option) && typeof option.id === "string" && typeof option.label === "string");
}

// Both ordinary phone chat and Web show each disclosure field up to 500 characters.
export function reviewOptions(rawRef: string, record: ReviewRecord) {
  const { title: question, message: details, options } = record.prompt;
  if (question.length > 500 || details.length > 500) return [];
  return options.flatMap(({ id: option, label }) => {
    const scope = scopeLabel(option, label);
    return scope ? [{ reviewRef: record.channel + ":" + rawRef, option, scope, question, details }] : [];
  });
}

export async function saveApproval(root: string, identity: string, record: ReviewRecord, signal: AbortSignal) {
  if (!isReviewRecord(record)) throw unavailable();
  if (!reviewOptions("", record).length) throw new GmailDecisionError("decision_not_displayable");
  return saveReadApproval(root, identity, record, signal).catch(storageFailure);
}

export async function loadReview(root: string, identity: string, owner: string, tool: string, params: Record<string, unknown>) {
  const ref = typeof params.reviewRef === "string" && refPattern.exec(params.reviewRef);
  if (!ref || params.action !== "review") throw unavailable();
  const channel = ref[1] as ReviewRecord["channel"];
  const rawRef = ref[2]!;
  const accepts = (value: unknown): value is ReviewRecord => isReviewRecord(value) && value.channel === channel &&
    (channel === "home" || value.owner === owner) &&
    tool === (value.operation === "search_threads" ? "gmail_search" : "gmail_read_thread");
  const record = await useReadApproval(root, identity, rawRef, channel, false, accepts).catch(storageFailure);
  if (!accepts(record)) throw unavailable();
  const options = reviewOptions(rawRef, record);
  if (!options.length) throw unavailable();
  const { action: _action, ...proposal } = params;
  const selection = options.find(option => isDeepStrictEqual(option, proposal));
  if (!selection && Object.keys(proposal).length !== 1) throw unavailable();
  // A lookup and an actual grant can never share execution authority, even in Full+.
  const binding = createHash("sha256").update(JSON.stringify([
    identity, owner, tool, params.reviewRef, record.requestState, selection ?? "inspect",
  ])).digest("hex");
  return { record, rawRef, options, selection, binding };
}

export async function submitReview(root: string, identity: string, review: Awaited<ReturnType<typeof loadReview>>) {
  if (!review.selection) throw unavailable();
  const matches = (value: unknown) => isDeepStrictEqual(value, review.record);
  if (review.record.channel === "home") {
    await acceptHomeReadApproval(root, identity, review.rawRef, review.selection.option, matches).catch(storageFailure);
  } else {
    await useReadApproval(root, identity, review.rawRef, "chat", true, matches).catch(storageFailure);
  }
}
