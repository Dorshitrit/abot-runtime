import type { WorkerCapabilityExecutionFreshness } from "../../orchestration/worker-capabilities/contracts.js";
import { STEERING_SUPERSEDED_SUMMARY } from "../../orchestration/worker-capabilities/execution/execution-freshness.js";
import type {
  CapabilityApprovalGate,
  BoundApprovalDecision,
  PreparedApprovalGroup,
} from "../../orchestration/worker-capabilities/approval-contracts.js";
import type { RequestToolResources } from "../../capabilities/request-tool-resources.js";
import type { ToolApprovalController } from "../../ports.js";

const WAIT_PARKED = "approval_wait_parked";

export function createRequestApprovalGate(params: {
  /** Without durable resources the calling client answers every approval inline. */
  resources?: RequestToolResources;
  controller?: ToolApprovalController;
  signal: AbortSignal;
  onEvent(name: string, payload: Record<string, unknown>): void;
}): CapabilityApprovalGate {
  return {
    async resolve(group, freshness) {
      params.signal.throwIfAborted();
      if (isApprovalSuperseded(freshness)) return { kind: "superseded" };
      if (params.resources && !params.resources.hasActiveWork())
        return { kind: "awaiting_approval" };
      return resolveLiveApprovals(group, params, freshness);
    },
  };
}

async function resolveLiveApprovals(
  group: PreparedApprovalGroup,
  params: Parameters<typeof createRequestApprovalGate>[0],
  freshness?: WorkerCapabilityExecutionFreshness,
): ReturnType<CapabilityApprovalGate["resolve"]> {
  const controller = params.controller;
  if (!controller) throw new Error("tool_approval_unavailable");
  const waiting = new AbortController();
  const abort = () => waiting.abort(params.signal.reason);
  params.signal.addEventListener("abort", abort, { once: true });
  if (params.signal.aborted) abort();
  const decisions: BoundApprovalDecision[] = [
    ...(group.initialDecisions ?? []),
  ];
  const received = new Set(decisions.map((entry) => entry.approvalId));
  const entries = group.entries.filter(
    (entry) =>
      entry.approvalRequest && !received.has(entry.approvalRequest.approvalId),
  );
  const tasks = entries.map(async (entry) => {
    const request = entry.approvalRequest!;
    params.onEvent("tool.approval.required", {
      approvalId: request.approvalId,
      executionId: entry.executionId,
      tool: request.call.tool,
      ...(request.meta ? { meta: request.meta } : {}),
    });
    const decision = await controller.requestToolApproval(request, {
      abortSignal: waiting.signal,
    });
    if (waiting.signal.aborted) return;
    decisions.push({
      approvalId: request.approvalId,
      actionFingerprint: entry.actionFingerprint,
      decision,
    });
  });
  let unsubscribe = () => {};
  const superseded = new Promise<"superseded">((resolve) => {
    if (!freshness) return;
    unsubscribe =
      freshness.subscribe?.(() => resolve("superseded")) ?? unsubscribe;
    if (!freshness.isCurrent()) resolve("superseded");
  });
  const allDecided = Promise.all(tasks).then(() => "decided" as const);
  const quiescent = params.resources
    ? [params.resources.waitForQuiescence(waiting.signal).then(() => "quiescent" as const)]
    : [];
  try {
    const result = await Promise.race([allDecided, ...quiescent, superseded]);
    params.signal.throwIfAborted();
    if (result === "superseded" || isApprovalSuperseded(freshness)) {
      closeSupersededRootApprovals(freshness, entries, params.onEvent);
      return { kind: "superseded" };
    }
    if (result === "decided") return { kind: "decisions", decisions };
    if (
      decisions.length ===
      group.entries.filter((entry) => entry.approvalRequest).length
    ) {
      return { kind: "decisions", decisions };
    }
    return { kind: "awaiting_approval", decisions };
  } finally {
    unsubscribe();
    waiting.abort(new Error(WAIT_PARKED));
    params.signal.removeEventListener("abort", abort);
    await Promise.allSettled([...tasks, ...quiescent]);
  }
}

function isApprovalSuperseded(
  freshness: WorkerCapabilityExecutionFreshness | undefined,
): boolean {
  if (!freshness) return false;
  return !freshness.isCurrent();
}

/** Close only the live cards opened here. No decision was committed for this group. */
function closeSupersededRootApprovals(
  freshness: WorkerCapabilityExecutionFreshness | undefined,
  entries: PreparedApprovalGroup["entries"],
  onEvent: Parameters<typeof createRequestApprovalGate>[0]["onEvent"],
) {
  if (freshness?.token.kind !== "request_steering_v1") return;
  for (const entry of entries) {
    const request = entry.approvalRequest!;
    onEvent("tool.approval.rejected", {
      approvalId: request.approvalId,
      executionId: entry.executionId,
      tool: request.call.tool,
      reason: STEERING_SUPERSEDED_SUMMARY,
    });
  }
}
