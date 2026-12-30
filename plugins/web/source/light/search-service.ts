import { WebPluginError } from "../errors.js";
import type { PublicHttpClient } from "../public-http.js";
import { coverageFor } from "../research.js";
import { buildSearchPresentation } from "../search-presentation.js";
import type { SearchExecution, SearchOptions } from "../search-types.js";
import { readLightConfig } from "./config.js";
import { planLookup } from "./lookup-plan.js";
import { catalogSitePlan } from "./query-scope.js";
import { createLinkedSearch } from "./linked-search.js";
import { createLightTransport } from "./crawl/transport.js";
import { createDocumentCache } from "./documents/document-cache.js";
import { rankLightDocuments } from "./ranking/document-ranking.js";
import { collectLightDocuments } from "./search-collection.js";
import type { LightSearchMetadata } from "./search-metadata.js";
import { selectLightSources } from "./sources/source-selection.js";
import { LightSearchUnavailableError } from "./search-unavailable.js";

function assertSupportedSearchOptions(options: SearchOptions): void {
  if (!options.country || options.country === "ALL") return;
  throw new WebPluginError(
    "web_search_option_unsupported",
    "Light search has no country-specific index. Omit country or use a domain filter.",
  );
}

function hasUnavailableCorpus(
  collection: Awaited<ReturnType<typeof collectLightDocuments>>,
  hitCount: number,
  budgetExhausted: boolean,
): boolean {
  if (budgetExhausted || hitCount > 0) return false;
  if (!collection.consultedSources.length) return false;
  return collection.inspectedPages === 0;
}

function createInitializedLightService(
  httpClient: PublicHttpClient,
  rawConfig: unknown,
) {
  const config = readLightConfig(rawConfig);
  const transport = createLightTransport({ httpClient, config });
  const cache = createDocumentCache(config);
  return Object.freeze({
    async search(
      queries: readonly string[],
      abortSignal?: AbortSignal,
      options: SearchOptions = {},
    ): Promise<SearchExecution> {
      assertSupportedSearchOptions(options);
      const catalog = catalogSitePlan(queries, options, config.sources);
      const lookup = planLookup(queries, options, catalog);
      const starts = options.startUrls ?? lookup?.starts.slice(0, 3);
      const linked = starts?.length
        ? createLinkedSearch(config, starts)
        : undefined;
      const session = transport.createSession(abortSignal, linked);
      try {
        const selected =
          linked?.sources ??
          (lookup?.scoped
            ? []
            : selectLightSources(
                lookup?.topics ?? catalog?.topics ?? queries,
                config.sources,
                config.sourceLimit,
                options,
                lookup?.catalogOptions ?? catalog?.catalogOptions,
              ));
        const collection = await collectLightDocuments({
          queries: catalog?.topics ?? queries,
          options,
          sources: selected,
          config,
          session,
          cache,
          lookup,
          linked,
        });
        session.assertActive();
        const ranked = rankLightDocuments(
          queries,
          collection.records,
          options,
          lookup,
          catalog,
        );
        const recordsByUrl = new Map(
          collection.records.map((record) => [
            record.document.canonicalUrl,
            record,
          ]),
        );
        const resultSourceIds = ranked.hits.map(
          ({ url }) => recordsByUrl.get(url)!.sourceId,
        );
        const snapshot = session.snapshot();
        const lightSearch: LightSearchMetadata = Object.freeze({
          kind: "web_search_scope",
          version: 1,
          provider: "light",
          ...(lookup
            ? {
                fastLookup: true,
                ...(lookup.skippedCatalogQueries
                  ? { skippedCatalogQueries: lookup.skippedCatalogQueries }
                  : {}),
                lookupStarts: selected.flatMap((source) =>
                  linked ? source.entryUrls : [],
                ),
              }
            : {}),
          scope:
            linked || lookup?.scoped ? "linked_pages" : "configured_sources",
          sourceSetId:
            linked || lookup?.scoped ? "linked-pages" : config.sourceSetId,
          sourceSetVersion: config.sourceSetVersion,
          selectedSources: Object.freeze([
            ...new Set([...selected.map(({ id }) => id), ...resultSourceIds]),
          ]),
          consultedSources: Object.freeze([
            ...new Set([...collection.consultedSources, ...resultSourceIds]),
          ]),
          stopReason:
            snapshot.stopReason ??
            (collection.candidatesOmitted ? "candidate_budget" : "completed"),
          requests: snapshot.requests,
          bytes: snapshot.bytes,
          decodedBytes: snapshot.decodedBytes,
          candidatesDiscovered: collection.candidatesDiscovered,
          candidatesOmitted: collection.candidatesOmitted,
          ...(collection.linkedSites
            ? {
                unopenedLinks: collection.linkedSites.map((link) => ({
                  ...link,
                  sourceId: options.reference?.(link.url),
                })),
              }
            : {}),
          cache: Object.freeze({
            mode: "memory",
            hits: collection.cacheHits,
            misses: collection.cacheMisses,
            staleServed: 0,
          }),
          sources: Object.freeze(
            ranked.hits.map(({ url }) => {
              const record = recordsByUrl.get(url)!;
              return Object.freeze({
                url,
                fetchedAt: record.fetchedAt,
                cacheState: collection.fetchedUrls.has(url)
                  ? ("fetched" as const)
                  : ("fresh_cache" as const),
                ...(record.document.publishedAt
                  ? { publishedAt: record.document.publishedAt }
                  : {}),
                ...(record.document.updatedAt
                  ? { updatedAt: record.document.updatedAt }
                  : {}),
              });
            }),
          ),
          sourceErrors: collection.failures,
        });
        if (
          hasUnavailableCorpus(
            collection,
            ranked.hits.length + (collection.linkedSites?.length ?? 0),
            !!snapshot.stopReason,
          )
        )
          throw new LightSearchUnavailableError(lightSearch);
        // All eligible hits came from readable pages. The smaller set chosen
        // for body presentation is tracked separately, including in discovery.
        const sourceRetrievals = ranked.hits.map((hit) => ({
          hit,
          page: recordsByUrl.get(hit.url)?.page,
        }));
        const presentation = buildSearchPresentation({
          results: ranked.results,
          sourceFetches: ranked.sourceFetches,
          sourceRetrievals,
          coverage: coverageFor({
            results: ranked.results,
            hits: ranked.hits,
            sourceFetches: sourceRetrievals,
            outputTruncated: false,
          }),
          lightSearch,
          options,
        });
        session.assertActive();
        return Object.freeze({
          queries: Object.freeze([...queries]),
          ...ranked,
          coverage: presentation.coverage,
          content: presentation.content,
          webSources: Object.freeze({
            version: 1,
            operation: "search",
            provider: "light",
            sources: presentation.sources,
          }),
          lightSearch,
        });
      } finally {
        session.dispose();
      }
    },
  });
}

export function createLightSearchService(params: {
  httpClient: PublicHttpClient;
  config?: unknown;
}) {
  let service: ReturnType<typeof createInitializedLightService> | undefined;
  return Object.freeze({
    search(
      queries: readonly string[],
      abortSignal?: AbortSignal,
      options?: SearchOptions,
    ): Promise<SearchExecution> {
      service ??= createInitializedLightService(
        params.httpClient,
        params.config,
      );
      return service.search(queries, abortSignal, options);
    },
  });
}
