import type { SearchOptions } from "../search-types.js";
import { queryScope, type CatalogSitePlan } from "./query-scope.js";
import type { LightConfig } from "./config.js";
import type { LightCachedDocument } from "./documents/document-cache.js";
import { rankLookupLinks, mergeLookupLinks } from "./ranking/lookup-links.js";

/** No external index. Keep filters attached to their own query, even in batches. */
export function planLookup(
  queries: readonly string[],
  options: SearchOptions,
  catalog?: CatalogSitePlan,
) {
  if (options.startUrls) return;
  if (!options.fastLookup && !catalog?.direct) return;
  const scopes =
    catalog?.direct ?? queries.map((query) => queryScope(query, options));
  const scoped = scopes.some((query) => query.scoped);
  // Give each query a turn before admitting additional starts from the same query.
  const unique = new Set<string>();
  const count = Math.max(0, ...scopes.map((query) => query.starts.length));
  for (let i = 0; i < count; i++) {
    for (const query of scopes) {
      const page = query.starts[i];
      if (page) unique.add(page);
    }
  }
  const starts = [...unique];
  const skippedCatalogQueries = scoped
    ? scopes.filter((query) => !query.scoped).length
    : 0;
  const topics = scopes.map((query) => query.topic);
  const catalogOptions = scopes.map((query) => query.scope);

  // Multiple starts can resolve to one deduplicated page. Only successful
  // visits in this search establish which queries can use that page.
  const resolvedStarts = new Map<string, string>();
  function recordVisit(requested: string, canonical: string) {
    if (scoped) resolvedStarts.set(requested, canonical);
  }

  // The network session is either public catalog or isolated linked search.
  // Unscoped queries must never borrow another query's starting pages.
  function eligible(index: number, record: LightCachedDocument) {
    const query = scopes[index]!;
    const url = record.document.canonicalUrl;
    if (query.scoped !== scoped || !query.allowed(url)) return false;
    return (
      !scoped || query.starts.some((start) => resolvedStarts.get(start) === url)
    );
  }

  function accepts(
    index: number,
    record: LightCachedDocument,
    matched: number,
    titleMatches: number,
  ) {
    const query = scopes[index]!;
    if (!eligible(index, record)) return false;
    const { termCount } = query;
    if (!termCount) return query.scoped;
    if (query.scoped) return matched > 0;
    // A single incidental word in a long page is not an answer to a broad query.
    return (
      matched >= Math.ceil((2 * termCount) / 3) &&
      (titleMatches > 0 || matched === termCount)
    );
  }

  function discover(
    records: readonly LightCachedDocument[],
    config: LightConfig,
    admitted: number,
    visited: ReadonlySet<string>,
  ) {
    const maxLinks = config.maxDepth
      ? Math.min(4, config.maxCandidates - admitted)
      : 0;
    const skippedStarts = Math.max(0, starts.length - 3);
    if (maxLinks <= 0) return { sites: [], omitted: skippedStarts };
    const known = [
      ...starts,
      ...records.flatMap(({ page, document }) => [
        document.canonicalUrl,
        ...(page ? [page.requestedUrl] : []),
      ]),
    ];
    const pages = records.filter(
      (record) =>
        visited.has(record.document.canonicalUrl) &&
        (scoped || !record.document.noIndex),
    );
    const ranked = mergeLookupLinks(
      scopes.map(({ scope, topic, termCount }, index) => {
        if (!termCount) return [];
        const docs = pages
          .filter((record) => eligible(index, record))
          .map(({ document }) =>
            scoped
              ? document
              : { ...document, links: document.lookupLinks ?? [] },
          );
        return rankLookupLinks([topic], known, docs, scope, !scoped);
      }),
    );
    const sites = ranked.slice(0, maxLinks);
    return {
      sites,
      omitted: ranked.length - sites.length + skippedStarts,
    };
  }
  return {
    scoped,
    skippedCatalogQueries,
    starts,
    topics,
    catalogOptions,
    recordVisit,
    discover,
    accepts,
  };
}

export type LookupPlan = NonNullable<ReturnType<typeof planLookup>>;
