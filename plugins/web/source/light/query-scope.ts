import { matchesSearchDomain } from "../search-options.js";
import type { SearchOptions } from "../search-types.js";
import { normalizeStartUrl } from "./linked-controls.js";
import { queryTerms } from "./ranking/query-normalization.js";
import type { LightSource } from "./sources/source-definition.js";

function publicDomain(raw: string): string | undefined {
  const host = raw.toLowerCase();
  if (host.length > 253 || !/\.[a-z]{2,63}$/u.test(host)) return;
  if (
    !host
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  )
    return;
  try {
    const url = normalizeStartUrl("https://" + host + "/");
    if (new URL(url).hostname === host) return host;
  } catch {
    // A malformed or non-public domain never becomes a network target.
  }
}

function explicitPage(raw: string): string | undefined {
  // Search text is not a request to forward parameters, fragments or credentials.
  if (raw.length > 500 || /[?#]/u.test(raw)) return;
  try {
    const url = normalizeStartUrl(raw);
    if (publicDomain(new URL(url).hostname)) return url;
  } catch {
    // Leave malformed URLs out of the crawl.
  }
}

function intersectDomains(a: string[], b: readonly string[]) {
  const result = new Set<string>();
  for (const left of a) {
    for (const right of b) {
      if (left === right || left.endsWith("." + right)) result.add(left);
      if (right.endsWith("." + left)) result.add(right);
    }
  }
  return [...result];
}

export function queryScope(query: string, options: SearchOptions) {
  const sites: string[] = [];
  const excluded = [...(options.excludeDomains ?? [])];
  const pages: string[] = [];
  const words: string[] = [];
  let scoped = !!options.fastLookup && !!options.includeDomains?.length;
  let hasSite = false;
  let hasPage = false;
  for (const word of query.split(/\s+/u)) {
    const operator = /^(-?)site:(.*)$/iu.exec(word);
    if (operator) {
      const domain = publicDomain(operator[2]!);
      if (operator[1]) {
        if (domain) excluded.push(domain);
        continue;
      }
      scoped = hasSite = true;
      if (domain) sites.push(domain);
      continue;
    }
    if (options.fastLookup && /^https:\/\//iu.test(word)) {
      scoped = hasPage = true;
      const page = explicitPage(word);
      if (page) pages.push(page);
      continue;
    }
    words.push(word);
  }
  const filters = (options.includeDomains ?? []).flatMap(
    (raw) => publicDomain(raw) ?? [],
  );
  let domains = hasSite ? sites : filters;
  if (hasSite && options.includeDomains?.length)
    domains = intersectDomains(sites, filters);
  const scope = {
    ...options,
    includeDomains: domains,
    excludeDomains: excluded,
  };
  const hasDomainFilter = hasSite || !!options.includeDomains?.length;
  const blocked =
    (hasDomainFilter && !domains.length) || (hasPage && !pages.length);
  const starts = hasPage
    ? pages
    : domains.map((host) => "https://" + host + "/");
  const allowed = (url: string) => !blocked && matchesSearchDomain(url, scope);
  return {
    scope,
    scoped,
    allowed,
    topic: words.join(" "),
    termCount: queryTerms(words.join(" ")).length,
    blocked,
    starts: scoped ? starts.filter(allowed) : [],
  };
}

function needsDirectLookup(start: string, sources: readonly LightSource[]) {
  const includeDomains = [new URL(start).hostname];
  return !sources.some((source) =>
    source.allowedOrigins.some((url) =>
      matchesSearchDomain(url, { includeDomains }),
    ),
  );
}

function directSiteScopes(
  scopes: ReturnType<typeof queryScope>[],
  sources: readonly LightSource[],
) {
  // A linked crawl is isolated from catalog feeds and caches. Keep catalog
  // queries in their original slots but count them as skipped in that mode.
  const explicit = scopes.map((query) => {
    if (query.starts.some((url) => needsDirectLookup(url, sources)))
      return query;
    return { ...query, scoped: false, starts: [] };
  });
  if (explicit.some((query) => query.scoped)) return explicit;
}

// Keep publisher feeds for catalog sites. Only a positive site: operator
// can authorize an EA start outside the catalog. A bare URL is just text.
export function catalogSitePlan(
  queries: readonly string[],
  options: SearchOptions,
  sources: readonly LightSource[],
) {
  if (options.fastLookup || options.startUrls) return;
  if (!queries.some((query) => /(?:^|\s)-?site:/iu.test(query))) return;
  const scopes = queries.map((query) => queryScope(query, options));
  return {
    direct: options.siteLookup ? directSiteScopes(scopes, sources) : undefined,
    scopes,
    topics: scopes.map((query) => query.topic),
    catalogOptions: scopes.map((query) => (query.blocked ? null : query.scope)),
  };
}

export type CatalogSitePlan = NonNullable<ReturnType<typeof catalogSitePlan>>;
