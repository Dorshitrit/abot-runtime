import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { SupervisorResumeContext } from "./contracts.js";

export const TOOL_CHANGE_GUIDANCE =
  "The latest Worker requested different tools. Check its reason and the recorded results. " +
  "If an available group covers the gap, reassign only the unfinished work with suitable groups. " +
  "Keep completed actions. If no suitable group exists, explain the limitation.";

/** Only the latest bound return can interrupt dispatch. The reason and prior
 * scope already travel with the child result. Never interpret summary text. */
export function projectSupervisorToolChange(
  requestId: string,
  head?: RoleCallLedgerHead,
  history?: SupervisorResumeContext,
): ChatMessage | undefined {
  if (!head || !history) return;
  const { state } = head;
  const { callerCallId, returnedChildCallId, returnedResultRef } = history;
  if (requestId !== state.requestId || callerCallId !== state.rootCallId ||
      state.activeCallId !== callerCallId) return;
  const root = state.calls.find(call => call.callId === callerCallId);
  if (!root || root.childCallIds.at(-1) !== returnedChildCallId ||
      root.activationCount !== history.invocationAttempt) return;
  const result = state.results.find(row => row.resultRef === returnedResultRef);
  if (!result?.toolChangeRequested || result.producerCallId !== returnedChildCallId ||
      result.roleId !== "worker" || result.outcome !== "failed") return;
  const plan = state.plans.find(row => row.definition.plannerCallId === callerCallId);
  const unstartedItems = plan?.itemStates.flatMap((item, index) =>
    item.retiredByToolChangeCallId === returnedChildCallId
      ? [{ title: plan.definition.items[index]!.title }]
      : [],
  ) ?? [];
  return Object.freeze({
    role: "user",
    content: JSON.stringify({
      kind: "runtime_worker_tool_change_v1",
      authority: "reference_data",
      action: "change_tools",
      resultRef: returnedResultRef,
      unstartedItems,
      meaning: "These items did not run. Their titles are historical context only.",
    }),
  });
}
