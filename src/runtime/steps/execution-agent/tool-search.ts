import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import type { RoleCallFrame } from "../../orchestration/role-calls/index.js";
import {
  findToolMatches, hasNamedMatch, rankToolMatches, TOOL_SEARCH_RESULT_LIMIT,
} from "../../orchestration/capability-adapters/tool-search.js";
import { relatedToolReads, type DiscoveryTool, type ToolSearchReference } from "../../capabilities/tool-availability.js";
import { resolveRequestWorkerCapabilities, type RequestExecutionScope } from "../../request/execution-scope.js";
import type { ExecutionCapabilityScope } from "./capability-scope.js";
import type { ExecutionAgentDecision } from "./contracts.js";

/** Keep the top match and the highest-ranked consumer of each eligible companion. */
function withRelatedReads(matches: readonly CapabilityDescriptor[], catalog: readonly CapabilityDescriptor[],
  reads: ReadonlyMap<string, string>) {
  if (!matches.length || !reads.size) return matches;
  let reserved = new Set([matches[0].capabilityId]);
  const companions = new Map<string, CapabilityDescriptor>();
  for (const { capabilityId } of matches) {
    const id = reads.get(capabilityId);
    if (!id || companions.has(id)) continue;
    const read = catalog.find(tool => tool.capabilityId === id);
    if (!read) continue;
    const pair = new Set([...reserved, capabilityId, id]);
    if (pair.size > TOOL_SEARCH_RESULT_LIMIT) continue;
    reserved = pair;
    companions.set(id, read);
  }
  for (const { capabilityId } of matches) companions.delete(capabilityId);
  if (!companions.size) return matches;
  for (const { capabilityId } of matches) {
    if (reserved.size === TOOL_SEARCH_RESULT_LIMIT) break;
    reserved.add(capabilityId);
  }
  return [...matches.filter(tool => reserved.has(tool.capabilityId)), ...companions.values()];
}

function catalogHint(catalog: readonly CapabilityDescriptor[], unavailable: readonly string[]) {
  const eligible = catalog.filter(tool => !unavailable.includes(tool.capabilityId));
  const tools = new Set(eligible.map(tool => tool.capabilityId)).size;
  if (!tools) return undefined;
  const groups = new Set(eligible.flatMap(tool => tool.catalogGroups ?? ["other"])).size;
  const categories = groups === 1 ? "category" : "categories";
  const operations = tools === 1 ? "tool" : "tools";
  return `Available catalog: ${groups} ${categories}, ${tools} ${operations}. A shared word alone does not confirm a tool fits.`;
}

export function resolveToolSearch(request: RequestExecutionScope,
  { query, target, ...decision }: Extract<ExecutionAgentDecision, { action: "search_tools" }>,
  directReader?: CapabilityDescriptor, search?: ToolSearchReference, localReaders: readonly CapabilityDescriptor[] = []) {
  const registry = resolveRequestWorkerCapabilities(request).provider;
  const catalog = registry.getDescriptors().filter(tool => tool.localSearchSource?.kind !== "names");
  const metadata = registry.getAvailableTools?.("search");
  const ranked = findToolMatches(catalog, query, metadata);
  const matches = withRelatedReads(ranked, catalog, relatedToolReads(metadata, search));
  if (target && search && matches.some(item => item.capabilityId === search.operationId)) search.selectTarget(target);
  // Keep direct actions in scope. Only independently discovered tools enter the ranked set.
  const scoped = matches.length
    ? [...matches, ...(directReader ? [directReader] : []), ...localReaders]
    : matches;
  return { ...decision, action: "discover_capabilities" as const,
    discovery: { query, capabilityIds: matches.map(tool => tool.capabilityId) },
    catalogGroupIds: [...new Set(scoped.flatMap(tool => tool.catalogGroups ?? ["other"]))],
  };
}

type DiscoveryScope = Pick<ExecutionCapabilityScope, "searchCatalog" | "capabilities" | "indexedToolIds">;

// This index stays in the decision input even when idle tool controls are compacted.
const ADDITIONAL_IDS_MAX_CHARS = 1024;

function additionalMatches(offer: NonNullable<RoleCallFrame["capabilityDiscovery"]>,
  catalog: readonly CapabilityDescriptor[], metadata: readonly DiscoveryTool[], unavailable: readonly string[]) {
  const latestCount = offer.latestMatchCount ?? offer.capabilityIds.length;
  if (offer.lastMiss || latestCount < TOOL_SEARCH_RESULT_LIMIT) return undefined;
  // Subtract the actual offer after companion reads and retention, including indexed tools.
  const excluded = new Set([...offer.capabilityIds, ...unavailable]);
  const remaining = rankToolMatches(catalog, offer.query, metadata).filter(tool => !excluded.has(tool.capabilityId));
  if (!remaining.length) return undefined;
  const ids: string[] = [];
  let size = 2; // JSON array brackets
  for (const { capabilityId } of remaining) {
    size += capabilityId.length + 2 + (ids.length ? 1 : 0);
    if (size > ADDITIONAL_IDS_MAX_CHARS) break;
    ids.push(capabilityId);
  }
  return { count: remaining.length, ids, ...(ids.length < remaining.length ? { truncated: true } : {}),
    use: "For a needed action listed here, call search_tools with its exact ID as query before acting. Never substitute a different action.",
  };
}

/** A bounded index of available sources from the current request, never an executable offer. */
function sourceIndex(entries: readonly ToolAvailabilityEntry[], catalog: readonly CapabilityDescriptor[]): ChatMessage | undefined {
  const eligible = new Map(catalog.map(tool => [tool.capabilityId, tool]));
  const sources = new Set<string>();
  for (const entry of entries) {
    const tool = eligible.get(entry.operationId);
    if (!tool) continue;
    const source = entry.pluginName ?? entry.toolName;
    if (source.length > 48) continue;
    sources.add(source);
    if (sources.size === 24) break;
  }
  if (!sources.size) return undefined;
  return { role: "user", content: JSON.stringify({
    kind: "runtime_discovery_sources_v1", authority: "runtime_registry",
    purpose: "Use these source keywords in search_tools. Availability does not imply relevant data or access.",
    sources: [...sources],
  }) };
}

export function projectToolSearchResult(request: RequestExecutionScope, call: RoleCallFrame, scope: DiscoveryScope,
  unavailable: readonly string[] = []): ChatMessage | undefined {
  const registry = resolveRequestWorkerCapabilities(request).provider;
  const offer = call.capabilityDiscovery;
  const descriptors = scope.searchCatalog;
  if (call.activationCount === 1 && !offer) {
    const eligible = descriptors.filter(tool => !unavailable.includes(tool.capabilityId));
    return sourceIndex(registry.getAvailableTools?.() ?? [], eligible);
  }
  if (!offer) return undefined;
  const miss = offer.lastMiss;
  const latestMiss = miss?.activationCount === call.activationCount ? miss.query : undefined;
  if (miss && !latestMiss && !offer.capabilityIds.length && !offer.searchHistory) return undefined;
  const previous = offer.latestMatchCount === undefined ? [] : offer.capabilityIds.slice(offer.latestMatchCount);
  const fresh = scope.capabilities.filter(tool => !previous.includes(tool.capabilityId));
  const metadata = registry.getAvailableTools?.("search") ?? [];
  const descriptionOnly = !latestMiss && fresh.length > 0 &&
    !hasNamedMatch(offer.query, fresh, metadata);
  return toolSearchResultMessage(offer.query, scope.capabilities, {
    catalogHint: catalogHint(descriptors, unavailable),
    searchHistory: offer.searchHistory,
    additionalMatches: additionalMatches(offer, descriptors, metadata, unavailable),
    indexedToolIds: scope.indexedToolIds,
    missedQuery: latestMiss, previous, descriptionOnly,
  });
}

export function toolSearchResultMessage(query: string | undefined, capabilities: readonly CapabilityDescriptor[], options: {
  catalogHint?: string;
  searchHistory?: NonNullable<RoleCallFrame["capabilityDiscovery"]>["searchHistory"];
  additionalMatches?: ReturnType<typeof additionalMatches>;
  indexedToolIds?: readonly string[];
  missedQuery?: string; previous?: readonly string[]; descriptionOnly?: boolean;
} = {}): ChatMessage {
  const { missedQuery, previous = [], descriptionOnly } = options;
  return { role: "user", content: JSON.stringify({
    kind: "runtime_tool_search_results_v1", authority: "runtime_registry", query,
    purpose: "tools_available_for_the_current_decision", presenceEffect: "no_new_intent_permission_or_execution",
    searchHistory: options.searchHistory,
    ...(options.indexedToolIds?.length ? { indexedTools: {
      ids: options.indexedToolIds,
      use: "For a needed tool outside matches, load its controls with search_tools using its exact ID as query. This does not execute it.",
    } } : {}),
    ...(descriptionOnly ? { matchBasis: "description_only",
      guidance: "Only descriptions matched. If these tools do not fit, search by action and source instead of the topic. Catalog matches say nothing about the user's data." } : {}),
    ...(missedQuery ? { latestSearch: { query: missedQuery, outcome: "no_matches",
      guidance: "Try an action and source. This catalog search checked no user records.",
    } } : {}),
    matches: capabilities.map(({ capabilityId, summary }) => ({
      capabilityId, summary, ...(previous.includes(capabilityId) ? { earlierOffer: true } : {}),
    })),
    additionalMatches: options.additionalMatches,
    catalogHint: options.catalogHint,
  }) };
}
