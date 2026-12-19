import { projectCapabilityScope, type CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import { resolveRequestWorkerCapabilities, type RequestExecutionScope } from "../../request/execution-scope.js";
import { CORE_TOOL_CONTRACTS } from "../../capabilities/core-tool-contracts.js";

export const codeModeId = CORE_TOOL_CONTRACTS.codeMode.normalInvocation.operations[0]!.operationId;

export type ExecutionCapabilityScope = Readonly<{
  capabilities: readonly CapabilityDescriptor[];
  indexedReadIds?: readonly string[];
  authorizedCapabilities: readonly CapabilityDescriptor[];
  codeModeEntryOperationIds: readonly string[];
  codeModeOperationIds: readonly string[];
  remainingExecutions: number;
  allowToolSearch: boolean;
  searchCatalog: Readonly<{ descriptors: readonly CapabilityDescriptor[]; codeModeEnabled: boolean }>;
}>;

export function resolveExecutionCapabilityScope(request: RequestExecutionScope,
  options: Readonly<{ head: RoleCallLedgerHead; call: RoleCallFrame; codeModeOperationIds?: readonly string[] }>): ExecutionCapabilityScope {
  const { call, head } = options;
  assertExecutionAgentCanonicalSource(request, head, call);
  const remainingExecutions = head.policy.limits.maxCapabilityExecutions - head.state.capabilityExecutions.length;
  const registry = resolveRequestWorkerCapabilities(request).provider;
  const catalog = remainingExecutions > 0 ? registry.getDescriptors() : [];
  const eligible = registry.getCodeModeOperationIds?.() ?? [];
  const discovery = projectDiscoveredCapabilityScope(call, catalog, eligible, options.codeModeOperationIds);
  return { ...discovery, remainingExecutions, allowToolSearch: catalog.length > 0,
    searchCatalog: { descriptors: catalog, codeModeEnabled: eligible.length > 0 },
  };
}

export function projectDiscoveredCapabilityScope(call: RoleCallFrame, catalog: readonly CapabilityDescriptor[],
  eligible: readonly string[] = [], selected: readonly string[] = []): Omit<ExecutionCapabilityScope, "remainingExecutions" | "allowToolSearch" | "searchCatalog"> {
  if (!call.workerCapabilityScope || catalog.length === 0) {
    return { capabilities: [], authorizedCapabilities: [], codeModeEntryOperationIds: [], codeModeOperationIds: [] };
  }
  const authorizedCapabilities = projectCapabilityScope({
    entries: catalog,
    scope: call.workerCapabilityScope, descriptorOf: entry => entry,
  }).entries;
  const byId = new Map(authorizedCapabilities.map(tool => [tool.capabilityId, tool]));
  // A saved search, including a legacy ranked wrapper, never restores an entry.
  const wrapper = byId.get(codeModeId);
  const ranked = (call.capabilityDiscovery?.capabilityIds ?? []).flatMap(id => byId.get(id) ?? []);
  const direct = wrapper ? ranked.filter(tool => tool !== wrapper) : ranked;
  const entryIds = wrapper ? direct.map(tool => tool.capabilityId).filter(id => eligible.includes(id)) : [];
  if (wrapper && selected.length && new Set(selected).size === selected.length && selected.every(id => entryIds.includes(id))) {
    return { capabilities: [wrapper], authorizedCapabilities, codeModeEntryOperationIds: [], codeModeOperationIds: Object.freeze([...selected]) };
  }
  return { capabilities: direct, authorizedCapabilities, codeModeEntryOperationIds: entryIds, codeModeOperationIds: [] };
}

export function assertExecutionAgentCanonicalSource(
  request: RequestExecutionScope,
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): void {
  if (
    head.state.requestId !== request.requestId ||
    head.state.phase !== "running" ||
    head.state.rootCallId !== call.callId ||
    head.state.activeCallId !== call.callId ||
    call.parentCallId !== null ||
    call.status !== "active"
  ) {
    throw new Error("execution_agent_head_invalid");
  }
}
