import type { RoleCallLedger } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveToolSearch } from "../../steps/execution-agent/tool-search.js";

export async function commitToolSearch(request: RequestExecutionScope, ledger: RoleCallLedger, query: string) {
  const head = ledger.current();
  const call = head.state.calls.find(frame => frame.callId === head.state.activeCallId)!;
  const { discovery, catalogGroupIds } = resolveToolSearch(request, { action: "search_tools", query });
  const result = await ledger.apply({ expectedHead: head, command: {
    type: "update_capability_scope", authority: "active_role", callId: call.callId,
    invocationAttempt: call.activationCount, mode: "discover", discovery, catalogGroupIds,
  } });
  if (!result.ok) throw new Error(`search_fixture_${result.code}`);
  return result.head;
}
