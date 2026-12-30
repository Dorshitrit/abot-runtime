import { mapWithConcurrency } from "./concurrency.js";
import { isWebPluginError, WebPluginError } from "./errors.js";
import type { WebFetchService } from "./fetch-service.js";
import { WEB_LIMITS } from "./limits.js";
import { matchesSearchDomain } from "./search-options.js";
import type {
  QueryResult,
  SearchCoverage,
  SearchHit,
  SearchOptions,
  SourceFetch,
} from "./search-types.js";

export function uniqueHits(
  results: readonly QueryResult[],
): readonly SearchHit[] {
  const seen = new Set<string>();
  return Object.freeze(
    results
      .flatMap(({ hits }) => hits)
      .filter(({ url }) => {
        if (seen.has(url)) return false;
        seen.add(url);
        return true;
      }),
  );
}

/** Select one new source per query each round, preserving upstream rank. */
export function fairSearchHits(
  results: readonly QueryResult[],
): readonly SearchHit[] {
  const remaining = results.map(({ hits }) => [...hits]);
  const seen = new Map<string, SearchHit>();
  while (remaining.some((queue) => queue.length)) {
    for (const queue of remaining) {
      let hit = queue.shift();
      while (hit && seen.has(hit.url)) hit = queue.shift();
      if (hit) seen.set(hit.url, hit);
    }
  }
  return Object.freeze([...seen.values()]);
}

function isSourceRetrievalInterrupted(
  error: unknown,
  abortSignal: AbortSignal,
): boolean {
  if (!isWebPluginError(error)) return false;
  if (error.code === "web_request_aborted") return true;
  return error.code === "web_request_timed_out" && abortSignal.aborted;
}

export async function fetchSources(
  hits: readonly SearchHit[],
  fetchService: WebFetchService,
  abortSignal: AbortSignal,
  options: SearchOptions = {},
): Promise<readonly SourceFetch[]> {
  const candidates = hits.slice(0, WEB_LIMITS.searchSourceFetches);
  const results: SourceFetch[] = [];
  for (
    let offset = 0;
    offset < candidates.length &&
    results.filter(({ page }) => !!page?.text.trim()).length <
      WEB_LIMITS.targetReadableSources;
    offset += WEB_LIMITS.searchSourceConcurrency
  ) {
    const batch = candidates.slice(
      offset,
      offset + WEB_LIMITS.searchSourceConcurrency,
    );
    const fetched = await mapWithConcurrency(
      batch,
      WEB_LIMITS.searchSourceConcurrency,
      async (hit): Promise<SourceFetch> => {
        try {
          const page = await fetchService.fetchPage(hit.url, abortSignal);
          if (!matchesSearchDomain(page.finalUrl, options))
            throw new WebPluginError(
              "web_search_source_blocked",
              "The source redirected outside the requested domain scope.",
            );
          return Object.freeze({ hit, page });
        } catch (error) {
          if (isSourceRetrievalInterrupted(error, abortSignal)) throw error;
          return Object.freeze({
            hit,
            errorCode: isWebPluginError(error)
              ? error.code
              : "web_response_invalid",
            error: isWebPluginError(error)
              ? error.message
              : "The source page could not be fetched.",
          });
        }
      },
    );
    results.push(...fetched);
  }
  return Object.freeze(results);
}

export function coverageFor(params: {
  results: readonly QueryResult[];
  hits: readonly SearchHit[];
  sourceFetches: readonly SourceFetch[];
  outputTruncated: boolean;
}): SearchCoverage {
  const pages = params.sourceFetches.flatMap(({ page }) =>
    page?.text.trim() ? [page] : [],
  );
  const readableChars = pages.reduce((sum, page) => sum + page.text.length, 0);
  const uniqueDomains = new Set(params.hits.map(({ domain }) => domain)).size;
  const readableDomains = new Set(
    pages.map(({ finalUrl }) => new URL(finalUrl).hostname),
  );
  const failedSourceFetches = params.sourceFetches.filter(
    ({ errorCode }) => !!errorCode,
  ).length;
  const coverageStatus =
    params.hits.length === 0 || pages.length === 0
      ? "weak"
      : pages.length >= 3 && readableDomains.size >= 3 && readableChars >= 1_500
        ? "sufficient"
        : "partial";
  return Object.freeze({
    queriesRun: params.results.length,
    resultsFound: params.hits.length,
    uniqueDomains,
    sourceFetchesAttempted: params.sourceFetches.length,
    readableSources: pages.length,
    partialSources: pages.filter(({ partialContent }) => partialContent).length,
    failedSourceFetches,
    readableChars,
    coverageStatus,
    outputTruncated: params.outputTruncated,
  });
}
