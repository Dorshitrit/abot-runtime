import { isRoleCapabilityId, type RoleCapabilityExecution } from "./contracts.js";

export const TOOL_QUERY_MAX_LENGTH = 256;
export const TOOL_SEARCH_RESULT_LIMIT = 10;
export const PREVIOUS_TOOL_LIMIT = 10;

/** A bounded registry selection captured with the activation that accepted it. */
export type CapabilityDiscovery = Readonly<{
  query: string;
  capabilityIds: readonly string[];
  /** Present only when the latest matches are followed by earlier discoveries. */
  latestMatchCount?: number;
  lastMiss?: Readonly<{ query: string; activationCount: number }>;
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

export function applyToolSearchResult(previous: CapabilityDiscovery | undefined, result: CapabilityDiscovery,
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

export function parseCapabilityDiscovery(input: unknown, activationCount = Number.MAX_SAFE_INTEGER): CapabilityDiscovery | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some(key => !["query", "capabilityIds", "latestMatchCount", "selectionPending", "lastMiss"].includes(key))) return undefined;
  // A pre-upgrade approval checkpoint can carry the old, inert selection flag.
  if ("selectionPending" in record && (record.selectionPending !== true || "latestMatchCount" in record)) return undefined;
  const { query, capabilityIds, latestMatchCount } = record;
  if (!isToolQuery(query)) return undefined;
  if (!Array.isArray(capabilityIds) || !validOfferSize(capabilityIds.length, latestMatchCount)) return undefined;
  if (!capabilityIds.every(isRoleCapabilityId) || new Set(capabilityIds).size !== capabilityIds.length) return undefined;
  const offer = { query, capabilityIds: Object.freeze([...capabilityIds]),
    ...(typeof latestMatchCount === "number" ? { latestMatchCount } : {}) };
  if (!("lastMiss" in record)) return Object.freeze(offer);
  if (!isSearchMiss(record.lastMiss, activationCount)) return undefined;
  return Object.freeze({ ...offer, lastMiss: Object.freeze({ ...record.lastMiss }) });
}
