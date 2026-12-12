import type { ChatMessage } from "../../../model-gateway/types.js";
import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import type { RoleCallFrame } from "../../orchestration/role-calls/index.js";
import { findToolMatches } from "../../orchestration/capability-adapters/tool-search.js";
import { resolveRequestWorkerCapabilities, type RequestExecutionScope } from "../../request/execution-scope.js";
import { codeModeId, type ExecutionCapabilityScope } from "./capability-scope.js";
import { CORE_TOOL_CONTRACTS } from "../../capabilities/core-tool-contracts.js";
import { codeModeContract } from "../../capabilities/code-mode/tool-contract.js";
import type { ExecutionAgentDecision } from "./contracts.js";

function isCodeModeLookup(query: string): boolean {
  const name = query.trim().toLowerCase().replace(/\s+/gu, "_");
  return name === codeModeId || name === "enter_code_mode" || name === CORE_TOOL_CONTRACTS.codeMode.name;
}

export function resolveToolSearch(request: RequestExecutionScope,
  { query, ...decision }: Extract<ExecutionAgentDecision, { action: "search_tools" }>) {
  const registry = resolveRequestWorkerCapabilities(request).provider;
  const catalog = registry.getDescriptors();
  const codeModeEnabled = Boolean(registry.getCodeModeOperationIds?.().length);
  const direct = codeModeEnabled ? catalog.filter(tool => tool.capabilityId !== codeModeId) : catalog;
  // A lookup of the execution mode itself discovers no new resource or authority.
  const matches = codeModeEnabled && isCodeModeLookup(query) ? [] : findToolMatches(direct, query, registry.getAvailableTools?.());
  return { ...decision, action: "discover_capabilities" as const,
    discovery: { query, capabilityIds: matches.map(tool => tool.capabilityId) },
    catalogGroupIds: [...new Set(matches.flatMap(tool => tool.catalogGroups ?? ["other"]))],
  };
}

type DiscoveryScope = Pick<ExecutionCapabilityScope, "capabilities" | "authorizedCapabilities" | "codeModeEntryOperationIds" | "codeModeOperationIds">;

export function projectToolSearchResult(request: RequestExecutionScope, call: RoleCallFrame, scope: DiscoveryScope): ChatMessage | undefined {
  const registry = resolveRequestWorkerCapabilities(request).provider;
  if (scope.codeModeOperationIds.length) {
    const ids = scope.codeModeOperationIds;
    const specs = new Map(registry.getCodeModeOperationSpecs?.(ids).map(spec => [spec.operationId, spec]));
    const operations = ids.map(operationId => specs.get(operationId) ?? {
      operationId, input: scope.authorizedCapabilities.find(tool => tool.capabilityId === operationId)!.controls,
    });
    return { role: "user", content: JSON.stringify({
      kind: "runtime_code_mode_reference_v1", authority: "runtime_registry", capabilityId: codeModeId,
      purpose: "script_reference_for_this_decision", presenceEffect: "no_new_intent_permission_or_execution",
      scriptSyntax: codeModeContract.operations[0].input.properties.script.description,
      result: "Each successful call returns {output, data}. output is text. resultDataSchema, when declared, describes data. Otherwise its shape is unknown.",
      operations,
    }) };
  }
  const offer = call.capabilityDiscovery;
  if (!offer) return undefined;
  const miss = offer.lastMiss;
  const latestMiss = miss?.activationCount === call.activationCount ? miss.query : undefined;
  if (miss && !latestMiss && !offer.capabilityIds.length) return undefined;
  const modeLookup = Boolean(latestMiss && isCodeModeLookup(latestMiss) && registry.getCodeModeOperationIds?.().length);
  return toolSearchResultMessage(offer.query, scope.capabilities, latestMiss, scope.codeModeEntryOperationIds.length > 0, modeLookup);
}

export function toolSearchResultMessage(query: string | undefined, capabilities: readonly CapabilityDescriptor[], missedQuery?: string,
  canEnterCodeMode = false, modeLookup = false): ChatMessage {
  return { role: "user", content: JSON.stringify({
    kind: "runtime_tool_search_results_v1", authority: "runtime_registry", query,
    purpose: "tools_available_for_the_current_decision", presenceEffect: "no_new_intent_permission_or_execution",
    ...(missedQuery ? { latestSearch: { query: missedQuery, outcome: modeLookup ? "execution_mode_lookup" : "no_matches",
      ...(modeLookup && !canEnterCodeMode ? { guidance: "Search for the operations needed for this task to find eligible reads." } : {}),
    } } : {}),
    ...(canEnterCodeMode ? { codeMode: { action: "enter_code_mode",
      guidance: "Choose the reads you need when one depends on another or when only selected result fields are needed." } } : {}),
    matches: capabilities.map(({ capabilityId, summary, effect }) => ({ capabilityId, summary, effect })),
  }) };
}
