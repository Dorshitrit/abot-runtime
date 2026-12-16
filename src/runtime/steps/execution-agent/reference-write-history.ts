import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RepresentedWrite } from "../../capabilities/tool-availability.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import { buildExecutionCapabilityResultMessage } from "./capability-result-context.js";
import { buildAcceptedActionMessage } from "./state-context.js";

/** Prepare a display-only replacement for a single intact, successful write and its receipt.
 * Compaction and retries still start from the original pair. */
export function referenceWriteHistory(
  head: RoleCallLedgerHead, callId: string, write: RepresentedWrite, kind: string,
) {
  for (const entry of head.state.capabilityExecutions) {
    const adapter = entry.exactResult;
    if (entry.callId !== callId || entry.capabilityId !== write.operationId ||
        entry.status !== "settled" || entry.outcome !== "succeeded" ||
        adapter?.kind !== "registered_tool_execution_result_v1" ||
        !adapter.result.ok || adapter.result.tool !== write.toolName) continue;
    const controls = JSON.parse(entry.controlsJson) as Record<string, unknown>;
    const value = controls[write.control];
    if (typeof value !== "string" || !write.matches(controls, adapter.result.content)) continue;

    const accepted = buildAcceptedActionMessage([entry]).toolCalls?.[0];
    const receipt = buildExecutionCapabilityResultMessage(head, entry, "model");
    if (!accepted || receipt.role !== "tool") continue;
    // Decode only runtime-authored JSON. Keep the operation, outcome and unrelated targets.
    const action = JSON.parse(accepted.arguments);
    delete action.invocation.controls[write.control];
    action.invocation.representedControl = { control: write.control, reference: kind, field: write.field };
    const result = JSON.parse(receipt.content);
    if (adapter.references) {
      result.result.adapterResult.references = adapter.references.filter(
        ref => ref.kind !== "tool_target" || ref.target !== value,
      );
    }
    const call = { ...accepted, arguments: JSON.stringify(action) };
    const content = JSON.stringify(result);
    return (messages: ChatMessage[]) => {
      const index = messages.findIndex(message => message.toolCalls?.length === 1 &&
        message.toolCalls[0]?.callId === accepted.callId && message.toolCalls[0]?.name === accepted.name &&
        message.toolCalls[0]?.arguments === accepted.arguments);
      if (index < 0) return messages;
      const before = messages[index + 1];
      if (before?.role !== "tool" || before.toolCallId !== entry.executionId ||
          before.toolName !== receipt.toolName || before.content !== receipt.content) return messages;
      const view = messages.slice();
      view[index] = { role: "assistant", content: "", toolCalls: [call] };
      view[index + 1] = { ...before, content };
      return view;
    };
  }
}
