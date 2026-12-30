import { isWebPluginError } from "../errors.js";
import type { SearchOptions } from "../search-types.js";
import type { LightConfig } from "./config.js";
import type { LookupPlan } from "./lookup-plan.js";
import type { LinkedSearch } from "./linked-search.js";
import type { LightCrawlSession } from "./crawl/transport.js";
import type {
  LightCachedDocument,
  LightDocumentCache,
} from "./documents/document-cache.js";
import { readLightDocument } from "./documents/document-reader.js";
import type { LightDocument } from "./documents/document-contract.js";
import {
  createSearchFrontier,
  type LightCrawlCandidate,
} from "./search-frontier.js";
import type { LightSource } from "./sources/source-definition.js";

export type LightSourceFailure = Readonly<{
  url: string;
  errorCode: string;
  error: string;
}>;

function isTerminalSearchError(error: unknown): boolean {
  if (!isWebPluginError(error)) return false;
  return error.code === "web_request_aborted";
}

function isCrawlBudgetStop(
  error: unknown,
  session: LightCrawlSession,
): boolean {
  if (!isWebPluginError(error)) return false;
  if (error.code !== "web_search_budget_exhausted") return false;
  // Capture the session stop reason even when this was the last pending
  // candidate. The shared limit is not an individual publisher failure.
  return !session.canContinue();
}

function isInspectedPage(document: LightDocument): boolean {
  // Reaching a feed or sitemap does not establish article availability.
  // An explicit noindex is a successful inspection with no eligible hit.
  if (document.kind !== "page") return false;
  if (document.noIndex) return true;
  return document.text.trim().length > 0;
}

export async function collectLightDocuments(params: {
  queries: readonly string[];
  options: SearchOptions;
  sources: readonly LightSource[];
  config: LightConfig;
  session: LightCrawlSession;
  cache: LightDocumentCache;
  linked?: LinkedSearch;
  lookup?: LookupPlan;
}) {
  const { session, config, cache, sources, linked } = params;
  const cached =
    linked || params.lookup?.scoped
      ? []
      : cache.forSources(
          new Set(config.sources.map(({ id }) => id)),
          Date.now(),
          !!params.lookup,
        );
  const records = new Map(
    cached.map((record) => [record.document.canonicalUrl, record]),
  );
  const fetchedUrls = new Set<string>();
  const visited = new Set<string>();
  const consultedSources = new Set<string>();
  const failures: LightSourceFailure[] = [];
  const frontier = createSearchFrontier(params.queries, config, params.options);
  let cacheHits = 0;
  let cacheMisses = 0;
  let inspectedPages = 0;

  // Round-robin entry admission gives every selected source a first opportunity.
  const entryCount = Math.max(
    0,
    ...sources.map(({ entryUrls }) => entryUrls.length),
  );
  for (let index = 0; index < entryCount; index += 1) {
    for (const source of sources) {
      const url = source.entryUrls[index];
      if (url)
        frontier.enqueue(
          { url, title: source.title, kind: "page" },
          source,
          0,
          true,
        );
    }
  }

  async function visit(candidate: LightCrawlCandidate): Promise<void> {
    consultedSources.add(candidate.source.id);
    try {
      const { record, fromCache } = await readLightDocument({
        url: candidate.url,
        sourceId: candidate.source.id,
        session,
        config,
        cache,
        linkedSearch: !!linked,
        lookup: !!params.lookup,
      });
      if (isInspectedPage(record.document)) inspectedPages += 1;
      if (fromCache) cacheHits += 1;
      else {
        cacheMisses += 1;
        fetchedUrls.add(record.document.canonicalUrl);
      }
      visited.add(record.document.canonicalUrl);
      params.lookup?.recordVisit(candidate.url, record.document.canonicalUrl);
      records.set(record.document.canonicalUrl, record);
      if (linked) return;
      for (const link of record.document.links) {
        frontier.enqueue(link, candidate.source, candidate.depth + 1);
      }
      for (const sitemap of session.sitemapsFor(
        new URL(candidate.url).origin,
      )) {
        frontier.enqueue(
          { url: sitemap, title: "", kind: "sitemap" },
          candidate.source,
          0,
        );
      }
    } catch (error) {
      if (isTerminalSearchError(error)) throw error;
      session.assertActive();
      if (isCrawlBudgetStop(error, session)) return;
      if (failures.length < 8)
        failures.push(
          Object.freeze({
            url: candidate.url,
            errorCode: isWebPluginError(error)
              ? error.code
              : "web_response_invalid",
            error: isWebPluginError(error)
              ? error.message.slice(0, 256)
              : "The Light source could not be read.",
          }),
        );
    }
  }

  while (frontier.hasPending()) {
    session.assertActive();
    if (!session.canContinue()) break;
    const settled = await Promise.allSettled(frontier.nextBatch().map(visit));
    const rejected = settled.find((result) => result.status === "rejected");
    if (rejected?.status === "rejected") throw rejected.reason;
  }
  session.assertActive();
  const finishedAt = Date.now();
  const currentRecords = [...records.values()].filter(
    (record) =>
      fetchedUrls.has(record.document.canonicalUrl) ||
      record.expiresAt > finishedAt,
  );
  const discovery = params.lookup?.discover(
    currentRecords,
    config,
    frontier.discovered(),
    visited,
  );
  const linkedSites =
    discovery?.sites ?? linked?.discover(params.queries[0]!, currentRecords);
  return Object.freeze({
    inspectedPages,
    linkedSites,
    records: Object.freeze(currentRecords) as readonly LightCachedDocument[],
    fetchedUrls,
    consultedSources: Object.freeze([...consultedSources]),
    failures: Object.freeze(failures),
    cacheHits,
    cacheMisses,
    candidatesDiscovered: frontier.discovered() + (linkedSites?.length ?? 0),
    candidatesOmitted:
      frontier.omitted() + (linked?.omitted() ?? 0) + (discovery?.omitted ?? 0),
  });
}
