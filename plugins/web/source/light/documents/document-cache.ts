import type { FetchedPage } from "../../content.js";
import type { LightConfig } from "../config.js";
import type { LightDocument } from "./document-contract.js";

export type LightCachedDocument = Readonly<{
  sourceId: string;
  document: LightDocument;
  fetchedAt: string;
  expiresAt: number;
  page?: FetchedPage;
}>;

type CacheEntry = Readonly<{
  value: LightCachedDocument;
  size: number;
  lookup: boolean;
}>;

// Distinct extraction policies share one eviction and byte budget.
function cacheKey(url: string, lookup: boolean): string {
  return lookup ? "lookup:" + url : url;
}

export function createDocumentCache(
  config: Pick<LightConfig, "cacheMaxDocuments" | "cacheMaxBytes">,
) {
  const entries = new Map<string, CacheEntry>();
  const aliases = new Map<string, string>();
  let bytes = 0;

  function remove(url: string): void {
    const entry = entries.get(url);
    if (!entry) return;
    bytes -= entry.size;
    entries.delete(url);
    for (const [alias, target] of aliases) {
      if (target === url) aliases.delete(alias);
    }
  }

  function get(
    url: string,
    now = Date.now(),
    lookup = false,
  ): LightCachedDocument | undefined {
    const key = cacheKey(url, lookup);
    const canonical = aliases.get(key) ?? key;
    const entry = entries.get(canonical);
    if (!entry) return undefined;
    if (entry.value.expiresAt <= now) {
      remove(canonical);
      return undefined;
    }
    entries.delete(canonical);
    entries.set(canonical, entry);
    return entry.value;
  }

  function put(
    value: LightCachedDocument,
    requestedUrl: string,
    now = Date.now(),
    lookup = false,
  ): void {
    const key = cacheKey(value.document.canonicalUrl, lookup);
    const excludedFromIndex = value.document.noIndex === true;
    if (excludedFromIndex) {
      remove(key);
      return;
    }
    if (value.expiresAt <= now) return;
    if (value.document.partial) return;
    if (config.cacheMaxDocuments === 0) return;
    const size = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (size > config.cacheMaxBytes) return;
    remove(key);
    while (
      entries.size >= config.cacheMaxDocuments ||
      bytes + size > config.cacheMaxBytes
    ) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
    }
    entries.set(key, { value, size, lookup });
    bytes += size;
    aliases.set(cacheKey(requestedUrl, lookup), key);
  }

  function forSources(
    sourceIds: ReadonlySet<string>,
    now = Date.now(),
    lookup = false,
  ): readonly LightCachedDocument[] {
    const values: LightCachedDocument[] = [];
    for (const [url, entry] of entries) {
      if (entry.value.expiresAt <= now) {
        remove(url);
        continue;
      }
      if (entry.lookup !== lookup) continue;
      if (sourceIds.has(entry.value.sourceId)) values.push(entry.value);
    }
    return Object.freeze(values);
  }

  return Object.freeze({
    get,
    put,
    forSources,
    size: () => entries.size,
    bytes: () => bytes,
  });
}

export type LightDocumentCache = ReturnType<typeof createDocumentCache>;
