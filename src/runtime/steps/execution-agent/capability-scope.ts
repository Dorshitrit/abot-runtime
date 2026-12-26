import { projectCapabilityScope, type CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import { resolveRequestWorkerCapabilities, type RequestExecutionScope } from "../../request/execution-scope.js";

export type ExecutionCapabilityScope = Readonly<{
  capabilities: readonly CapabilityDescriptor[];
  localSearchReaders?: readonly CapabilityDescriptor[];
  indexedToolIds?: readonly string[];
  authorizedCapabilities: readonly CapabilityDescriptor[];
  remainingExecutions: number;
  allowToolSearch: boolean;
  searchCatalog: readonly CapabilityDescriptor[];
}>;

export function resolveExecutionCapabilityScope(request: RequestExecutionScope,
  options: Readonly<{ head: RoleCallLedgerHead; call: RoleCallFrame }>): ExecutionCapabilityScope {
  const { call, head } = options;
  assertExecutionAgentCanonicalSource(request, head, call);
  const remainingExecutions = head.policy.limits.maxCapabilityExecutions - head.state.capabilityExecutions.length;
  const registry = resolveRequestWorkerCapabilities(request).provider;
  const catalog = remainingExecutions > 0 ? registry.getDescriptors() : [];
  const authorizedCapabilities = call.workerCapabilityScope && catalog.length ? projectCapabilityScope({
    entries: catalog,
    scope: call.workerCapabilityScope, descriptorOf: entry => entry,
  }).entries : [];
  const byId = new Map(authorizedCapabilities.filter(tool => tool.localSearchSource?.kind !== "names").map(tool => [tool.capabilityId, tool]));
  // A saved search can select only operations still available in this request.
  const capabilities = (call.capabilityDiscovery?.capabilityIds ?? []).flatMap(id => byId.get(id) ?? []);
  const localSearchReaders = (call.workerCapabilityScope ? authorizedCapabilities : catalog)
    .filter(tool => tool.localSearchSource);
  const searchCatalog = catalog.filter(tool => tool.localSearchSource?.kind !== "names");
  return { capabilities, authorizedCapabilities, remainingExecutions,
    ...(localSearchReaders.length ? { localSearchReaders } : {}),
    allowToolSearch: searchCatalog.length > 0, searchCatalog };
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
