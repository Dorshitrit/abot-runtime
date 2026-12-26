import { requiresToolActionApproval } from "../../../../capabilities/tool-permission-mode.js";
import { hasRequestGrant } from "../../../capabilities/request-extension.js";
import { isCoreToolAutomaticRead } from "../../../capabilities/core-tool-contracts.js";
import type { ToolCall } from "../../../../capabilities/tool-types.js";
import {
  buildToolExecutorEventMetadata,
  type ToolEventExecutorIdentity,
} from "../shared/event-metadata.js";
import type {
  ToolApprovalController,
  ToolApprovalRequest,
  ToolApprovalDecision,
  ToolPermissionMode,
} from "../../../ports.js";
import type { BoundOperation, RegisteredToolNormalInvocationRejection } from "../shared/contracts.js";
import { rejectNormalInvocation } from "../shared/rejection.js";

/** Both accepted source and normalized target must share the native exemption. */
export function requiresRegisteredToolActionApproval(
  mode: ToolPermissionMode,
  source: BoundOperation,
  target: BoundOperation,
): boolean {
  const force = source.operation.approval === "always" || target.operation.approval === "always";
  if (!requiresToolActionApproval(mode, force)) return false;
  if (force) return true;
  if (source.registration.definition === target.registration.definition &&
      hasRequestGrant(source.registration.definition)) return false;
  if (!isCoreToolAutomaticRead(source.registration.toolName, source.operation)) return true;
  return !isCoreToolAutomaticRead(target.registration.toolName, target.operation);
}

function recommendsFullPlusForForcedAction(
  mode: ToolPermissionMode,
  force: boolean,
): boolean {
  if (mode !== "full_access") return false;
  return force;
}

export async function requestNormalInvocationApproval(params: {
  preparedRequest?: ToolApprovalRequest;
  decision?: ToolApprovalDecision;
  decisionRecorded?: boolean;
  executionId?: string;
  executorIdentity?: ToolEventExecutorIdentity;
  requestId: string;
  abortSignal: AbortSignal;
  toolPermissionMode: ToolPermissionMode;
  toolApprovalController?: ToolApprovalController;
  nextApprovalId(): string;
  onEvent?(name: string, payload: Record<string, unknown>): void;
  call: ToolCall;
  eventMeta?: Record<string, unknown>;
  force: boolean;
  /** Captured operation policy; omitted for ordinary direct approval callers. */
  requiredByOperationPolicy?: boolean;
  /** A tool-owned explicit requirement cannot be waived by any permission mode. */
  requiresExplicitApproval?: boolean;
}): Promise<
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; rejection: RegisteredToolNormalInvocationRejection }>
> {
  const required = params.requiresExplicitApproval === true ||
    (params.requiredByOperationPolicy ??
      requiresToolActionApproval(params.toolPermissionMode, params.force));
  if (!required) {
    return Object.freeze({ ok: true as const });
  }
  const approvalId =
    params.preparedRequest?.approvalId ?? params.nextApprovalId();
  if (params.decision)
    return applyDecision(params, approvalId, params.decision);

  params.onEvent?.("tool.approval.required", {
    ...buildToolExecutorEventMetadata(params.executorIdentity),
    ...(params.executionId ? { executionId: params.executionId } : {}),
    approvalId,
    tool: params.call.tool,
    ...(!params.requiresExplicitApproval && recommendsFullPlusForForcedAction(
      params.toolPermissionMode,
      params.force,
    )
      ? { recommendedToolPermissionMode: "full_plus" }
      : {}),
    ...(params.eventMeta ? { meta: params.eventMeta } : {}),
  });
  if (!params.toolApprovalController) {
    const message =
      "Tool approval is required, but no approval controller is configured.";
    params.onEvent?.("tool.approval.rejected", {
      ...buildToolExecutorEventMetadata(params.executorIdentity),
      ...(params.executionId ? { executionId: params.executionId } : {}),
      approvalId,
      tool: params.call.tool,
      reason: message,
    });
    return {
      ok: false,
      rejection: rejectNormalInvocation("tool_approval_unavailable", message),
    };
  }
  const decision = await params.toolApprovalController.requestToolApproval(
    {
      ...(params.preparedRequest ?? {
        requestId: params.requestId,
        approvalId,
        call: params.call,
        ...(params.eventMeta ? { meta: params.eventMeta } : {}),
      }),
    },
    { abortSignal: params.abortSignal },
  );
  return applyDecision(params, approvalId, decision);
}

/**
 * A decision without a reason is the approver's plain decline. Cancelled prompts,
 * malformed client responses and unattended callers supply their own reason, so
 * this text never describes them.
 */
export const USER_DECLINED_APPROVAL_MESSAGE =
  "The user was asked to approve this action and declined. It did not run.";

function applyDecision(
  params: Parameters<typeof requestNormalInvocationApproval>[0],
  approvalId: string,
  decision: ToolApprovalDecision,
) {
  if (decision.approved) {
    if (!params.decisionRecorded)
      params.onEvent?.("tool.approval.granted", {
        ...buildToolExecutorEventMetadata(params.executorIdentity),
        ...(params.executionId ? { executionId: params.executionId } : {}),
        approvalId,
        tool: params.call.tool,
      });
    return Object.freeze({ ok: true as const });
  }
  const message = decision.reason?.trim() || USER_DECLINED_APPROVAL_MESSAGE;
  if (!params.decisionRecorded)
    params.onEvent?.("tool.approval.rejected", {
      ...buildToolExecutorEventMetadata(params.executorIdentity),
      ...(params.executionId ? { executionId: params.executionId } : {}),
      approvalId,
      tool: params.call.tool,
      reason: message,
    });
  return {
    ok: false as const,
    rejection: rejectNormalInvocation("tool_approval_rejected", message),
  };
}
