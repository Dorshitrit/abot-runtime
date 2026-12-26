import { isRoleCapabilityId, type RoleCapabilityExecution } from "./contracts.js";

export const TOOL_QUERY_MAX_LENGTH = 256;
export const TOOL_SEARCH_RESULT_LIMIT = 10;
export const PREVIOUS_TOOL_LIMIT = 10;
const RECENT_SEARCH_LIMIT = 3;

type SearchAttempt = Readonly<{ query: string; returned: number; attempts: number }>;
type SearchHistory = Readonly<{
  attemptsThisRequest: number;
  /** Oldest first, grouping consecutive identical queries with the same result count. */
  recent: readonly SearchAttempt[];
}>;

/** A bounded registry selection captured with the activation that accepted it. */
export type CapabilityDiscovery = Readonly<{
  query: string;
  capabilityIds: readonly string[];
  /** Present only when the latest matches are followed by earlier discoveries. */
  latestMatchCount?: number;
  lastMiss?: Readonly<{ query: string; activationCount: number }>;
  /** Reducer-owned. Live commands and older checkpoints carry no history. */
  searchHistory?: SearchHistory;
}>;

function isToolQuery(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= TOOL_QUERY_MAX_LENGTH;
}

function isSearchMiss(value: unknown, activationCount: number): value is NonNullable<CapabilityDiscovery["lastMiss"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const miss = value as Record<string, unknown>;
  return Object.keys(miss).length === 2 && isToolQuery(miss.query) &&
    typeof miss.activationCount === "number" && Number.isSafeInteger(miss.activationCount) &&
    miss.activationCount > 0 && miss.activationCount <= activationCount;
}

type Invocation = Pick<RoleCapabilityExecution, "callId" | "capabilityId">;

/** Only reorder prior offers. An execution elsewhere must never introduce a new ID. */
function earlierOffers(previous: readonly string[], latest: readonly string[], callId: string,
  executions: readonly Invocation[]): readonly string[] {
  const earlier = new Set(previous.filter(id => !latest.includes(id)));
  const used: string[] = [];
  for (let i = executions.length - 1; i >= 0 && used.length < PREVIOUS_TOOL_LIMIT; i--) {
    const action = executions[i]!;
    if (action.callId !== callId) continue;
    if (earlier.delete(action.capabilityId)) used.push(action.capabilityId);
  }
  return [...used, ...earlier].slice(0, PREVIOUS_TOOL_LIMIT);
}

function recordSearch(history: SearchHistory | undefined, result: CapabilityDiscovery): SearchHistory {
  const recent = [...(history?.recent ?? [])];
  const last = recent.at(-1);
  const query = result.query;
  const returned = result.capabilityIds.length;
  const repeated = last?.query === query && last.returned === returned;
  if (repeated) recent.pop();
  recent.push({ query, returned, attempts: repeated ? last.attempts + 1 : 1 });
  return { attemptsThisRequest: (history?.attemptsThisRequest ?? 0) + 1, recent: recent.slice(-RECENT_SEARCH_LIMIT) };
}

export function applyToolSearchResult(previous: CapabilityDiscovery | undefined, result: CapabilityDiscovery,
  activationCount: number, callId: string, executions: readonly Invocation[]): CapabilityDiscovery {
  const offer = mergeToolOffers(previous, result, activationCount, callId, executions);
  return { ...offer, searchHistory: recordSearch(previous?.searchHistory, result) };
}

function mergeToolOffers(previous: CapabilityDiscovery | undefined, result: CapabilityDiscovery,
  activationCount: number, callId: string, executions: readonly Invocation[]): CapabilityDiscovery {
  if (result.capabilityIds.length === 0) {
    const offer = previous?.capabilityIds.length ? previous : result;
    return { ...offer, lastMiss: { query: result.query, activationCount } };
  }
  if (!previous?.capabilityIds.length) return result;
  const retained = earlierOffers(previous.capabilityIds, result.capabilityIds, callId, executions);
  if (!retained.length) return result;
  return { query: result.query, latestMatchCount: result.capabilityIds.length,
    capabilityIds: Object.freeze([...result.capabilityIds, ...retained]) };
}

function validOfferSize(count: number, latest: unknown): boolean {
  if (latest === undefined) return count <= TOOL_SEARCH_RESULT_LIMIT;
  if (typeof latest !== "number" || !Number.isSafeInteger(latest)) return false;
  if (latest < 1 || latest > TOOL_SEARCH_RESULT_LIMIT) return false;
  return count > latest && count - latest <= PREVIOUS_TOOL_LIMIT;
}

function isSearchAttempt(value: unknown): value is SearchAttempt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return Object.keys(entry).length === 3 && isToolQuery(entry.query) &&
    typeof entry.returned === "number" && Number.isInteger(entry.returned) &&
    entry.returned >= 0 && entry.returned <= TOOL_SEARCH_RESULT_LIMIT &&
    typeof entry.attempts === "number" && Number.isSafeInteger(entry.attempts) && entry.attempts > 0;
}

function parseSearchHistory(value: unknown, offer: CapabilityDiscovery, activationCount: number): SearchHistory | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return;
  const { attemptsThisRequest, recent } = value as Record<string, unknown>;
  const latestActivation = offer.lastMiss?.activationCount ?? activationCount;
  // The root starts at activation one and advances once per accepted search.
  if (typeof attemptsThisRequest !== "number" || !Number.isSafeInteger(attemptsThisRequest) ||
      attemptsThisRequest < 1 || attemptsThisRequest >= latestActivation) return;
  if (!Array.isArray(recent) || !recent.length || recent.length > RECENT_SEARCH_LIMIT) return;
  const entries: SearchAttempt[] = [];
  let visible = 0;
  for (const item of recent) {
    if (!isSearchAttempt(item)) return;
    visible += item.attempts;
    entries.push(Object.freeze({ ...item }));
  }
  if (visible > attemptsThisRequest || (entries.length < RECENT_SEARCH_LIMIT && visible !== attemptsThisRequest)) return;
  const latest = entries.at(-1)!;
  const returned = offer.lastMiss ? 0 : offer.latestMatchCount ?? offer.capabilityIds.length;
  if (latest.query !== (offer.lastMiss?.query ?? offer.query) || latest.returned !== returned) return;
  return Object.freeze({ attemptsThisRequest, recent: Object.freeze(entries) });
}

export function parseCapabilityDiscovery(input: unknown, activationCount = Number.MAX_SAFE_INTEGER): CapabilityDiscovery | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const allowed = ["query", "capabilityIds", "latestMatchCount", "selectionPending", "lastMiss", "searchHistory"];
  if (Object.keys(record).some(key => !allowed.includes(key))) return undefined;
  // A pre-upgrade approval checkpoint can carry the old, inert selection flag.
  if ("selectionPending" in record && (record.selectionPending !== true || "latestMatchCount" in record)) return undefined;
  const { query, capabilityIds, latestMatchCount } = record;
  if (!isToolQuery(query)) return undefined;
  if (!Array.isArray(capabilityIds) || !validOfferSize(capabilityIds.length, latestMatchCount)) return undefined;
  if (!capabilityIds.every(isRoleCapabilityId) || new Set(capabilityIds).size !== capabilityIds.length) return undefined;
  const lastMiss = isSearchMiss(record.lastMiss, activationCount) ? Object.freeze({ ...record.lastMiss }) : undefined;
  if ("lastMiss" in record && !lastMiss) return undefined;
  const saved = { query, capabilityIds: Object.freeze([...capabilityIds]),
    ...(typeof latestMatchCount === "number" ? { latestMatchCount } : {}),
    ...(lastMiss ? { lastMiss } : {}) };
  if (!("searchHistory" in record)) return Object.freeze(saved);
  const searchHistory = parseSearchHistory(record.searchHistory, saved, activationCount);
  if (!searchHistory) return undefined;
  return Object.freeze({ ...saved, searchHistory });
}
