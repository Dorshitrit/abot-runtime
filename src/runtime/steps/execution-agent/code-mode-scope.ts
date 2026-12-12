import type { RoleCallFrame } from "../../orchestration/role-calls/index.js";
import { resolveRequestWorkerCapabilities, type RequestExecutionScope } from "../../request/execution-scope.js";
import type { RootNestedOperationAdmission } from "../../request/root-contract.js";
import { codeModeId, projectDiscoveredCapabilityScope } from "./capability-scope.js";

type Invocation =
  | Readonly<{ action: "invoke_capability"; capabilityId: string }>
  | Readonly<{ action: "invoke_capabilities"; invocations: readonly { capabilityId: string }[] }>;

/** Only the EA decision following an explicit entry can carry this grant to the adapter. */
export function resolveExecutionAgentNestedOperationAdmission(
  request: RequestExecutionScope, call: RoleCallFrame, decision: Invocation, selected: readonly string[],
): RootNestedOperationAdmission | undefined {
  if (!selected.length || call.parentCallId !== null) return undefined;
  const usesWrapper = decision.action === "invoke_capability" ? decision.capabilityId === codeModeId
    : decision.invocations.some(invocation => invocation.capabilityId === codeModeId);
  if (!usesWrapper) return undefined;
  const registry = resolveRequestWorkerCapabilities(request).provider;
  const { codeModeOperationIds } = projectDiscoveredCapabilityScope(
    call, registry.getDescriptors(), registry.getCodeModeOperationIds?.(), selected,
  );
  if (!codeModeOperationIds.length) return undefined;
  return Object.freeze({ capabilityId: codeModeId, admittedOperationIds: codeModeOperationIds });
}
