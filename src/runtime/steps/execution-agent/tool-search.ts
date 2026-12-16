import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import type { RoleCallFrame } from "../../orchestration/role-calls/index.js";
import { discoverySource, findToolMatches, hasNamedMatch } from "../../orchestration/capability-adapters/tool-search.js";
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
  { query, ...decision }: Extract<ExecutionAgentDecision, { action: "search_tools" }>,
  directReader?: CapabilityDescriptor) {
  const registry = resolveRequestWorkerCapabilities(request).provider;
  const catalog = registry.getDescriptors();
  const codeModeEnabled = Boolean(registry.getCodeModeOperationIds?.().length);
  const direct = codeModeEnabled ? catalog.filter(tool => tool.capabilityId !== codeModeId) : catalog;
  // A lookup of the execution mode itself discovers no new resource or authority.
  const matches = codeModeEnabled && isCodeModeLookup(query) ? [] : findToolMatches(direct, query, registry.getAvailableTools?.());
  // A successful search establishes a group scope. Preserve the already offered reader
  // without ranking it, retaining extra tool IDs or admitting it to a script.
  const scoped = matches.length && directReader ? [...matches, directReader] : matches;
  return { ...decision, action: "discover_capabilities" as const,
    discovery: { query, capabilityIds: matches.map(tool => tool.capabilityId) },
    catalogGroupIds: [...new Set(scoped.flatMap(tool => tool.catalogGroups ?? ["other"]))],
  };
}

type DiscoveryScope = Pick<ExecutionCapabilityScope, "initialCatalog" | "capabilities" | "authorizedCapabilities" | "codeModeEntryOperationIds" | "codeModeOperationIds">;

/** A bounded index of read sources from the current request, never an executable offer. */
function sourceIndex(entries: readonly ToolAvailabilityEntry[], catalog: readonly CapabilityDescriptor[]): ChatMessage | undefined {
  const eligible = new Map(catalog.map(tool => [tool.capabilityId, tool]));
  const sources = new Set<string>();
  let workspace = false;
  for (const entry of entries) {
    const tool = eligible.get(entry.operationId);
    if (entry.effect !== "read_only" || !tool || tool.effect !== "observation") continue;
    const source = discoverySource(tool, entry);
    if (source.length > 48) continue;
    if (tool.runtimePathControlIds?.length) workspace = true;
    sources.add(source);
    if (sources.size === 24) break;
  }
  if (!sources.size) return undefined;
  return { role: "user", content: JSON.stringify({
    kind: "runtime_discovery_sources_v1", authority: "runtime_registry",
    purpose: "Use these source keywords in search_tools. Availability does not imply relevant data or access.",
    ...(workspace
      ? { workspace: "For personal records with no named source, try 'search files'. Look at filenames before guessing exact wording." } : {}),
    sources: [...sources],
  }) };
}

export function projectToolSearchResult(request: RequestExecutionScope, call: RoleCallFrame, scope: DiscoveryScope,
  unavailable: readonly string[] = []): ChatMessage | undefined {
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
      result: "Each successful call returns {content, data}. content is text. A distinct summary is optional. resultDataSchema, when declared, describes data. Otherwise its shape is unknown.",
      operations,
    }) };
  }
  const offer = call.capabilityDiscovery;
  if (scope.initialCatalog) {
    const eligible = scope.initialCatalog.filter(tool => !unavailable.includes(tool.capabilityId));
    return sourceIndex(registry.getAvailableTools?.() ?? [], eligible);
  }
  if (!offer) return undefined;
  const miss = offer.lastMiss;
  const latestMiss = miss?.activationCount === call.activationCount ? miss.query : undefined;
  if (miss && !latestMiss && !offer.capabilityIds.length) return undefined;
  const modeLookup = Boolean(latestMiss && isCodeModeLookup(latestMiss) && registry.getCodeModeOperationIds?.().length);
  const previous = offer.latestMatchCount === undefined ? [] : offer.capabilityIds.slice(offer.latestMatchCount);
  const fresh = scope.capabilities.filter(tool => !previous.includes(tool.capabilityId));
  const descriptionOnly = !latestMiss && fresh.length > 0 &&
    !hasNamedMatch(offer.query, fresh, registry.getAvailableTools?.() ?? []);
  return toolSearchResultMessage(offer.query, scope.capabilities, {
    missedQuery: latestMiss, canEnterCodeMode: scope.codeModeEntryOperationIds.length > 0, modeLookup, previous, descriptionOnly,
  });
}

export function toolSearchResultMessage(query: string | undefined, capabilities: readonly CapabilityDescriptor[], options: {
  missedQuery?: string; canEnterCodeMode?: boolean; modeLookup?: boolean; previous?: readonly string[]; descriptionOnly?: boolean;
} = {}): ChatMessage {
  const { missedQuery, canEnterCodeMode, modeLookup, previous = [], descriptionOnly } = options;
  return { role: "user", content: JSON.stringify({
    kind: "runtime_tool_search_results_v1", authority: "runtime_registry", query,
    purpose: "tools_available_for_the_current_decision", presenceEffect: "no_new_intent_permission_or_execution",
    ...(descriptionOnly ? { matchBasis: "description_only",
      guidance: "Only descriptions matched. If these tools do not fit, search by action and source instead of the topic. Catalog matches say nothing about the user's data." } : {}),
    ...(missedQuery ? { latestSearch: { query: missedQuery, outcome: modeLookup ? "execution_mode_lookup" : "no_matches",
      ...(!modeLookup ? { guidance: "Try an action and source. This catalog search checked no user records." }
        : !canEnterCodeMode ? { guidance: "Search for the operations needed for this task to find eligible reads." } : {}),
    } } : {}),
    ...(canEnterCodeMode ? { codeMode: { action: "enter_code_mode",
      guidance: "Choose the reads you need when one depends on another or when only selected result fields are needed." } } : {}),
    matches: capabilities.map(({ capabilityId, summary, effect }) => ({
      capabilityId, summary, effect, ...(previous.includes(capabilityId) ? { earlierOffer: true } : {}),
    })),
  }) };
}
