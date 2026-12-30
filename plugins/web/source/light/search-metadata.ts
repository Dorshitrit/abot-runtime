import { quoteUntrusted } from "../untrusted-text.js";
import { quotedWindow } from "../search-output/quoted-window.js";
import type { LinkedSite } from "./ranking/linked-sites.js";

export type LightSearchMetadata = Readonly<{
  kind: "web_search_scope";
  version: 1;
  provider: "light";
  scope: "configured_sources" | "linked_pages";
  fastLookup?: boolean;
  skippedCatalogQueries?: number;
  lookupStarts?: readonly string[];
  sourceSetId: string;
  sourceSetVersion: number;
  selectedSources: readonly string[];
  consultedSources: readonly string[];
  stopReason:
    | "completed"
    | "time_budget"
    | "request_budget"
    | "byte_budget"
    | "candidate_budget";
  requests: number;
  bytes: number;
  decodedBytes: number;
  candidatesDiscovered: number;
  candidatesOmitted: number;
  unopenedLinks?: readonly (LinkedSite & { sourceId?: string })[];
  cache: Readonly<{
    mode: "memory";
    hits: number;
    misses: number;
    staleServed: 0;
  }>;
  sources: readonly Readonly<{
    url: string;
    fetchedAt: string;
    cacheState: "fetched" | "fresh_cache";
    publishedAt?: string;
    updatedAt?: string;
  }>[];
  sourceErrors: readonly Readonly<{
    url: string;
    errorCode: string;
    error: string;
  }>[];
}>;

export function projectLightSearchEventMeta(metadata?: LightSearchMetadata) {
  return metadata ? { lightSearch: metadata } : {};
}

function renderUnopenedLinks(links: LightSearchMetadata["unopenedLinks"]) {
  if (!links) return [];
  const lines = [
    `Linked sites found: ${links.length}. These links have not been opened by this search. Use web_open to check a destination before citing it.`,
  ];
  for (const { url, linkedFrom, title, sourceId } of links) {
    lines.push(
      `   linked_from_host_json: ${quoteUntrusted(quotedWindow(new URL(linkedFrom).host, 256).text)}`,
      `   link_text_json: ${quoteUntrusted(quotedWindow(title, 180).text)}`,
      `   unopened_url_json: ${quoteUntrusted(url)}`,
    );
    if (sourceId)
      lines.push(`   open_target_json: ${quoteUntrusted(sourceId)}`);
  }
  return lines;
}

function lookupGuidance(metadata: LightSearchMetadata) {
  const notes: string[] = [];
  if (metadata.skippedCatalogQueries)
    notes.push(
      "Run the skipped catalog queries separately. This batch checked only explicit starting sites.",
    );
  if (metadata.sourceErrors.length)
    notes.push(
      `Light lookup: ${metadata.sourceErrors.length} source collection errors.`,
    );
  if (!metadata.sources.length && !metadata.unopenedLinks?.length) {
    notes.push(
      metadata.scope === "linked_pages"
        ? "No match on the selected sites. Open a specific page with web_open or report the gap."
        : "No match. Rewording searches the same limited catalog. Add a known public HTTPS starting URL to the query, or report the gap.",
    );
  } else if (metadata.sources.length) {
    notes.push(
      "A retrieved page may only partially match. Check the evidence before citing it.",
    );
  }
  return notes;
}

export function renderLightSearchMetadata(
  metadata?: LightSearchMetadata,
): readonly string[] {
  if (!metadata) return [];
  const {
    sources: _sources,
    selectedSources,
    consultedSources,
    sourceErrors,
    unopenedLinks,
    lookupStarts: _starts,
    ...summary
  } = metadata;
  const errorCounts = new Map<string, number>();
  for (const { errorCode } of sourceErrors)
    errorCounts.set(errorCode, (errorCounts.get(errorCode) ?? 0) + 1);
  const rendered = {
    ...summary,
    selectedSourceCount: selectedSources.length,
    consultedSourceCount: consultedSources.length,
    sourceErrorCounts: Object.fromEntries(errorCounts),
  };
  return [
    metadata.scope === "linked_pages"
      ? "Search scope: linked discovery from the supplied starting pages. Coverage is limited to this search."
      : "Search scope: configured source sites only. Results come from retrieved pages and unexpired cached documents.",
    ...(metadata.fastLookup ? lookupGuidance(metadata) : []),
    "Retrieval timestamps show the original fetch time. Publication and update dates come from the page when declared.",
    `light_search_metadata_json: ${quoteUntrusted(JSON.stringify(rendered))}`,
    ...renderUnopenedLinks(unopenedLinks),
  ];
}

export function renderLightSourceFreshness(
  url: string,
  metadata?: LightSearchMetadata,
): readonly string[] {
  const source = metadata?.sources.find((candidate) => candidate.url === url);
  if (!source) return [];
  const { url: _url, ...freshness } = source;
  return [
    `   source_freshness_json: ${quoteUntrusted(JSON.stringify(freshness))}`,
  ];
}
