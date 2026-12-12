import { isRoleCapabilityId } from "./contracts.js";

export const TOOL_QUERY_MAX_LENGTH = 256;
export const TOOL_SEARCH_RESULT_LIMIT = 10;

/** A bounded registry selection captured with the activation that accepted it. */
export type CapabilityDiscovery = Readonly<{
  query: string;
  capabilityIds: readonly string[];
  selectionPending?: true;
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

export function applyToolSearchResult(previous: CapabilityDiscovery | undefined, result: CapabilityDiscovery,
  activationCount: number): CapabilityDiscovery {
  if (result.capabilityIds.length === 0) {
    const offer = previous?.capabilityIds.length ? previous : result;
    return { ...offer, lastMiss: { query: result.query, activationCount } };
  }
  return result.capabilityIds.length > 1 ? { ...result, selectionPending: true } : result;
}

export function parseCapabilityDiscovery(input: unknown, activationCount = Number.MAX_SAFE_INTEGER): CapabilityDiscovery | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some(key => !["query", "capabilityIds", "selectionPending", "lastMiss"].includes(key))) return undefined;
  if ("selectionPending" in record && record.selectionPending !== true) return undefined;
  const { query, capabilityIds } = record;
  if (!isToolQuery(query)) return undefined;
  if (!Array.isArray(capabilityIds) || capabilityIds.length > TOOL_SEARCH_RESULT_LIMIT) return undefined;
  if (!capabilityIds.every(isRoleCapabilityId) || new Set(capabilityIds).size !== capabilityIds.length) return undefined;
  const offer = { query, capabilityIds: Object.freeze([...capabilityIds]),
    ...(record.selectionPending === true ? { selectionPending: true as const } : {}) };
  if (!("lastMiss" in record)) return Object.freeze(offer);
  if (!isSearchMiss(record.lastMiss, activationCount)) return undefined;
  return Object.freeze({ ...offer, lastMiss: Object.freeze({ ...record.lastMiss }) });
}
