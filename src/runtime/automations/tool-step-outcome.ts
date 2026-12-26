import type { ToolExecutionResult, ToolNormalInvocationEffect } from "../../capabilities/tool-types.js";
import { hasToolAbortReceipt } from "../../capabilities/tool-interruption.js";
import type { RegisteredToolNormalInvocationResult } from "../adapters/registered-tool-normal-invocations/shared/contracts.js";

export type AutomationToolStepOutcome =
  | Readonly<{
      kind: "settled";
      ok: boolean;
      effect?: ToolNormalInvocationEffect;
      result: ToolExecutionResult;
      completionActions: readonly { type: string; target?: string; details?: string }[];
      errorCode?: string;
    }>
  | Readonly<{ kind: "rejected"; code: string; message: string }>
  | Readonly<{ kind: "uncertain"; code: string; message: string }>;

export function classifyAutomationToolDispatchFailure(
  error: unknown,
  signal: AbortSignal,
  effect: ToolNormalInvocationEffect | undefined,
  dispatched: boolean,
): AutomationToolStepOutcome {
  // With no receipt after dispatch, a plugin may already have applied changes.
  if (dispatched && effect !== "read_only")
    return { kind: "uncertain", code: "automation_effect_uncertain", message: String(error) };
  if (signal.aborted && error === signal.reason)
    return { kind: "rejected", code: "request_aborted", message: String(error) };
  return { kind: "rejected", code: "automation_tool_failed", message: String(error) };
}

export function projectAutomationToolStepOutcome(
  settled: RegisteredToolNormalInvocationResult,
  effect: ToolNormalInvocationEffect | undefined,
  dispatched: boolean,
  modelContextMissing: boolean,
): AutomationToolStepOutcome {
  if (settled.status === "rejected" && dispatched && effect !== "read_only")
    return { kind: "uncertain", code: "automation_effect_uncertain", message: settled.message };
  if (settled.status === "rejected")
    return { kind: "rejected", code: settled.code, message: settled.message };
  if (hasToolAbortReceipt(settled.result) && dispatched && effect !== "read_only")
    return { kind: "uncertain", code: "automation_effect_uncertain", message: settled.result.content };
  return {
    kind: "settled",
    ok: settled.result.ok && !modelContextMissing,
    ...(settled.effect ? { effect: settled.effect } : {}),
    result: settled.result,
    completionActions: settled.completionActions,
    ...(modelContextMissing ? { errorCode: "automation_tool_model_context_missing" } : {}),
  };
}
