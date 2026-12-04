import { isDeepStrictEqual } from "node:util";
import { findHomeApproval, useReadApproval } from "../account/read-approvals.cjs";
import { hasGmailIdentifier, hasGmailPageToken } from "./gmail-content-screen.js";
import { GmailDecisionError, GmailInputRequired } from "./gmail-elicitation.js";
import { requestGmailRead } from "./gmail-mcp.js";
import { GmailMcpError, isRecord } from "./gmail-read-errors.js";
import { HOME_INBOX_LIMIT, readHomeInbox, readHomeMessage, type HomeInboxProgress } from "./home-inbox.js";
import { isReviewRecord, reviewOptions, saveApproval, type ReviewRecord } from "./read-approval.js";

export async function findHomeReview(root: string, identity: string, target: string) {
  const saved = await findHomeApproval(root, identity, target);
  if (!saved) return;
  if (!isReviewRecord(saved.record) || saved.record.channel !== "home" || saved.record.target !== target)
    throw new GmailDecisionError("decision_unavailable");
  if (saved.approvedChoice && !reviewOptions(saved.ref, saved.record).some(option => option.option === saved.approvedChoice))
    throw new GmailDecisionError("decision_unavailable");
  return { ...saved, record: saved.record };
}

type HomeReview = NonNullable<Awaited<ReturnType<typeof findHomeReview>>>;
type HomeReadContext = Parameters<typeof readHomeInbox>[0];

export function presentHomeReview(ref: string, record: ReviewRecord) {
  const options = reviewOptions(ref, record);
  if (!options.length) throw new GmailMcpError("approval_required");
  return { approval: {
    reference: options[0].reviewRef,
    tool: record.operation === "get_thread" ? "gmail_read_thread" : "gmail_search",
    target: record.operation === "get_thread" ? record.args.threadId : record.args.query,
    scopes: options.map(option => option.scope),
  } };
}

function restoreInboxProgress(raw: unknown): HomeInboxProgress {
  if (!isRecord(raw) || typeof raw.query !== "string" || !/^in:inbox(?: after:\d{4}\/\d{2}\/\d{2})?$/u.test(raw.query) ||
      !Number.isInteger(raw.page) || Number(raw.page) < 0 || Number(raw.page) > 4 ||
      (raw.pageToken !== undefined && !hasGmailPageToken(raw.pageToken)) ||
      (raw.nextPageToken !== undefined && !hasGmailPageToken(raw.nextPageToken)) ||
      !Array.isArray(raw.visited) || raw.visited.length > 4 || !raw.visited.every(hasGmailPageToken) ||
      !Array.isArray(raw.seen) || raw.seen.length > 32 || !raw.seen.every(hasGmailIdentifier) ||
      !Array.isArray(raw.expand) || raw.expand.length > 8 || !raw.expand.every(hasGmailIdentifier) ||
      !Array.isArray(raw.latest) || raw.latest.length > HOME_INBOX_LIMIT)
    throw new GmailDecisionError("decision_unavailable");
  return raw as HomeInboxProgress;
}

// Keep the newest screened headers that fit with this exact challenge and
// cursor in the existing private-file limit. Never alter the approved call.
function fitInboxProgress(record: ReviewRecord, progress: HomeInboxProgress) {
  const saved = { ...progress, latest: [...progress.latest] };
  record.progress = saved;
  while (saved.latest.length && Buffer.byteLength(JSON.stringify(record)) > 32_768) {
    saved.latest.pop();
    saved.truncated = true;
  }
}

class HomeReviewRequired extends Error {
  constructor(readonly result: ReturnType<typeof presentHomeReview>) { super("gmail_home_review_required"); }
}

export async function runHomeRead(root: string, identity: string, target: string, context: HomeReadContext,
  saved?: HomeReview): Promise<Record<string, unknown>> {
  let pending = saved;
  const step: NonNullable<HomeReadContext["step"]> = async (operation, args, progress) => {
    const previous = pending;
    pending = undefined;
    let decision;
    if (previous) {
      const { approvedChoice, record } = previous;
      if (!approvedChoice || record.operation !== operation || !isDeepStrictEqual(record.args, args))
        throw new GmailDecisionError("decision_unavailable");
      // Consume the private receipt before submitting the authorized call, including on an uncertain reply.
      await useReadApproval(root, identity, previous.ref, "home", true, value => isDeepStrictEqual(value, record), approvedChoice);
      decision = { requestState: record.requestState, choiceId: approvedChoice, round: record.round };
    }
    try {
      return await requestGmailRead(operation, args, context.token, context.signal, context.fetchImpl, context.assertCurrent, decision);
    } catch (error) {
      if (!(error instanceof GmailInputRequired)) throw error;
      const record: ReviewRecord = { ...error.challenge, channel: "home", operation, args, target, progress,
        round: (previous?.record.round ?? 0) + 1 };
      if (progress) fitInboxProgress(record, progress);
      const ref = await saveApproval(root, identity, record, context.signal);
      context.assertCurrent();
      throw new HomeReviewRequired(presentHomeReview(ref, record));
    }
  };
  try {
    if (target === "inbox")
      return await readHomeInbox({ ...context, step }, saved ? restoreInboxProgress(saved.record.progress) : undefined);
    const [kind, threadId, messageId, extra] = target.split("/");
    if (kind !== "message" || extra !== undefined || !hasGmailIdentifier(threadId) || !hasGmailIdentifier(messageId))
      throw new GmailMcpError("invalid_input");
    return await readHomeMessage({ ...context, step }, threadId, messageId);
  } catch (error) {
    if (error instanceof HomeReviewRequired) return error.result;
    throw error;
  }
}
