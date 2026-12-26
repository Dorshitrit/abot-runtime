import { LOCAL_NAME_SEARCH_PROTOCOL } from "../../capabilities/local-name-search.js";
import { isRequestOnlyToolResult } from "../capabilities/core-tool-contracts.js";
import type { ExecutionPolicyAuthoritySnapshot, RoleCapabilityExecution } from "../orchestration/role-calls/contracts.js";

/** One frozen-policy gate for EA history capture, preparation and payload consumers. */
export function hasExecutionHistoryAuthority(
  authority: ExecutionPolicyAuthoritySnapshot | undefined,
): boolean {
  return authority?.id === "execution-agent-v1";
}

/** The settled receipt outlives the original tool grant on approval resume. */
export function canRetainToolResult(execution: RoleCapabilityExecution): boolean {
  if (execution.status !== "settled") return false;
  const receipt = execution.exactResult;
  if (receipt?.kind === "registered_tool_execution_result_v1" &&
      receipt.result.data?.resultProtocol === LOCAL_NAME_SEARCH_PROTOCOL) return false;
  return !isRequestOnlyToolResult(execution.capabilityId, execution.controlsJson);
}
