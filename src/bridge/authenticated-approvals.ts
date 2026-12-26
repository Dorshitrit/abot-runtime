import type { ToolApprovalController, ToolApprovalDecision } from "../runtime/ports.js";

type PendingApproval = { allowLegacy: boolean; finish: (decision: ToolApprovalDecision) => void };

/** Accepted requests outlive phone channels; losing transport cannot decide a pending approval. */
export function createAuthenticatedApprovals() {
  let stopped = false;
  const pending = new Map<string, PendingApproval>();
  const waiters = new Set<PendingApproval>();
  const cancelled = () => ({ approved: false, reason: "Tool approval was cancelled." });
  // A response without a boolean answer is not the approver's decision and must not read as a decline.
  const invalid = () => ({ approved: false, reason: "Tool approval response was invalid." });

  return {
    controller(allowLegacy = true): ToolApprovalController {
      return { requestToolApproval: (request, controls) => new Promise(resolve => {
        if (stopped || controls?.abortSignal?.aborted) { resolve(cancelled()); return; }
        let settled = false;
        const entry: PendingApproval = { allowLegacy, finish };
        function finish(decision: ToolApprovalDecision) {
          if (settled) return;
          settled = true;
          waiters.delete(entry);
          if (pending.get(request.approvalId) === entry) pending.delete(request.approvalId);
          controls?.abortSignal?.removeEventListener("abort", abort);
          resolve(decision);
        }
        function abort() { finish(cancelled()); }
        pending.set(request.approvalId, entry);
        waiters.add(entry);
        controls?.abortSignal?.addEventListener("abort", abort, { once: true });
      }) };
    },
    decide(message: Record<string, unknown>): void {
      const entry = pending.get(String(message.approvalId));
      if (!entry?.allowLegacy) throw new Error("approval_not_pending");
      if (typeof message.approved !== "boolean") { entry.finish(invalid()); return; }
      entry.finish({ approved: message.approved,
        reason: typeof message.reason === "string" ? message.reason : undefined });
    },
    stop(): void {
      stopped = true;
      for (const entry of waiters) entry.finish(cancelled());
      pending.clear();
    },
  };
}

export type AuthenticatedApprovals = ReturnType<typeof createAuthenticatedApprovals>;
