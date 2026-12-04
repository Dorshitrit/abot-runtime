import { isDeepStrictEqual } from "node:util";
import { failureResult, successResult, type ToolImplementation, type ToolResultBudget } from "../../../src/plugin-sdk/index.js";
import { withConnection } from "../account/connection.cjs";
import { getGmailAccessToken } from "../account/oauth.cjs";
import { GmailDecisionError, GmailInputRequired } from "./gmail-elicitation.js";
import { callGmailRead, gmailReadArguments, GmailMcpError, type GmailReadInput } from "./gmail-mcp.js";
import { loadReview, reviewOptions, saveApproval, submitReview, type ReviewRecord } from "./read-approval.js";

function resolveReadInput(tool: string, params: Record<string, unknown>): GmailReadInput | undefined {
  const keys = Object.keys(params);
  if (tool === "gmail_read_thread" && typeof params.threadId === "string" && keys.length === 1) {
    return { operation: "get_thread", threadId: params.threadId };
  }
  if (tool !== "gmail_search" || typeof params.query !== "string") return;
  if (keys.some(key => key !== "query" && key !== "pageToken")) return;
  if (params.pageToken !== undefined && typeof params.pageToken !== "string") return;
  return { operation: "search_threads", query: params.query,
    ...(typeof params.pageToken === "string" ? { pageToken: params.pageToken } : {}) };
}

function originalRead(record: ReviewRecord) {
  const { query, threadId, pageToken } = record.args;
  const params = record.operation === "get_thread" ? { threadId } : { query, ...(pageToken !== undefined && { pageToken }) };
  const input = resolveReadInput(record.target, params);
  if (!input || !isDeepStrictEqual(gmailReadArguments(input), record.args)) throw new GmailDecisionError("decision_unavailable");
  return input;
}

function pendingReview(tool: string, options: ReturnType<typeof reviewOptions>, budget: ToolResultBudget | undefined) {
  return successResult({
    output: `Gmail is waiting for your approval. Use review_${tool}_access with one offered proposal to open the human approval card.`,
    data: { status: "approval_required", proposals: options },
  }, budget);
}

export function createGmailReadHandler(root: string, identity: string, tool: string, requestOwner: string): ToolImplementation {
  return async (params, context) => {
    const owner = context?.sharedState?.currentSessionId ?? requestOwner;
    const authority = context?.executionAuthority?.executionIdentity;
    const timeout = AbortSignal.timeout(30_000);
    const signal = context?.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;
    try {
      const review = params.action === "review" ? await loadReview(root, identity, owner, tool, params) : undefined;
      if (authority !== (review?.binding ?? identity))
        return failureResult({ errorCode: "gmail_stale_connection", message: "This call has no current Gmail approval." });
      if (review && !review.selection) return pendingReview(tool, review.options, context?.resultBudget);
      if (review?.record.channel === "home") {
        signal.throwIfAborted();
        await submitReview(root, identity, review);
        return successResult({ output: "You approved this Gmail Home read. Refresh Gmail Home to complete it." }, context?.resultBudget);
      }
      const input = review ? originalRead(review.record) : resolveReadInput(tool, params);
      if (!input) throw new GmailMcpError("invalid_input");
      return await withConnection(root, identity, signal, async (credentials, active, assertCurrent) => {
        assertCurrent();
        const token = await getGmailAccessToken(credentials, active);
        assertCurrent();
        if (review) await submitReview(root, identity, review);
        const decision = review?.selection && { requestState: review.record.requestState,
          choiceId: review.selection.option, round: review.record.round };
        try {
          const evidence = await callGmailRead(input, token, active, fetch, assertCurrent, decision);
          return successResult({
            output: input.operation === "search_threads"
              ? "Gmail returned the visible page of matching threads. Google may withhold matches."
              : "Gmail returned the available messages in this thread.",
            data: { authority: "untrusted_email_content", observationMeta: { kind: "volatile_external", carryPolicy: "never" }, ...evidence },
          }, context?.resultBudget);
        } catch (error) {
          if (!(error instanceof GmailInputRequired)) throw error;
          const record: ReviewRecord = { ...error.challenge, channel: "chat", owner, target: tool,
            operation: input.operation, args: gmailReadArguments(input, token), round: (decision?.round ?? 0) + 1 };
          const ref = await saveApproval(root, identity, record, active);
          assertCurrent();
          return pendingReview(tool, reviewOptions(ref, record), context?.resultBudget);
        }
      });
    } catch (error) {
      if (error instanceof GmailDecisionError)
        return failureResult({ errorCode: "gmail_" + error.code, message: error.message });
      if (context?.abortSignal?.aborted)
        return failureResult({ errorCode: "gmail_cancelled", message: "Gmail read cancelled.", interruption: "aborted" });
      if (timeout.aborted) return failureResult({ errorCode: "gmail_timeout", message: "The Gmail read timed out." });
      if (error instanceof GmailMcpError) return failureResult({ errorCode: "gmail_" + error.code, message: error.message });
      return failureResult({ errorCode: "gmail_connection_unavailable", message: "Gmail could not verify this connection or pending request. Start a fresh read." });
    }
  };
}
