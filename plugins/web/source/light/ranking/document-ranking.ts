import { WEB_LIMITS } from "../../limits.js";
import { fairSearchHits } from "../../research.js";
import { matchesSearchDomain } from "../../search-options.js";
import type {
  QueryResult,
  SearchHit,
  SearchOptions,
  SourceFetch,
} from "../../search-types.js";
import type { LookupPlan } from "../lookup-plan.js";
import type { CatalogSitePlan } from "../query-scope.js";
import type { LightCachedDocument } from "../documents/document-cache.js";
import { matchesDateWindow } from "./date-window.js";
import {
  preferredLanguage,
  queryTerms,
  textTerms,
} from "./query-normalization.js";

type IndexedPage = Readonly<{
  record: LightCachedDocument;
  title: ReadonlySet<string>;
  frequencies: ReadonlyMap<string, number>;
  words: number;
  language?: string;
  datedEntry: boolean;
}>;

// Use a publisher's dated feed links as ranking hints only. They cannot
// supply a missing page date, or qualify a page for a date-filtered search.
function datedFeedEntries(records: readonly LightCachedDocument[]) {
  const entries = new Map<string, Set<string>>();
  for (const { sourceId, document } of records) {
    if (document.kind !== "feed") continue;
    const urls = entries.get(sourceId) ?? new Set<string>();
    for (const link of document.links) {
      if (link.publishedAt) urls.add(link.url);
    }
    entries.set(sourceId, urls);
  }
  return entries;
}

function matchesPageScope(
  record: LightCachedDocument,
  options: SearchOptions,
): boolean {
  const page = record.document;
  if (page.kind !== "page" || page.noIndex) return false;
  if (!page.text.trim()) return false;
  if (!matchesSearchDomain(page.canonicalUrl, options)) return false;
  return matchesDateWindow(page, options);
}

function indexPage(
  record: LightCachedDocument,
  terms: ReadonlySet<string>,
  counts: Map<string, number>,
  entries: ReadonlyMap<string, Set<string>>,
): IndexedPage {
  const title = new Set(queryTerms(record.document.title));
  const body = textTerms(
    record.document.text
      .split(/\n+/u)
      .filter((line) => line.trim() !== record.document.title)
      .join(" "),
  );
  const frequencies = new Map<string, number>();
  for (const word of body) {
    if (!terms.has(word)) continue;
    frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
  }
  for (const term of terms) {
    if (!title.has(term) && !frequencies.has(term)) continue;
    counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  return {
    record,
    title,
    frequencies,
    words: body.length,
    datedEntry:
      !!record.document.publishedAt ||
      entries
        .get(record.sourceId)
        ?.has(record.page?.requestedUrl ?? record.document.canonicalUrl) ===
        true,
    language: preferredLanguage(record.document.text.slice(0, 800)),
  };
}

// Weight rare terms above boilerplate shared across the collected corpus.
// Title concentration and term coverage favor focused articles over indexes.
function scorePage(
  page: IndexedPage,
  terms: readonly string[],
  weights: ReadonlyMap<string, number>,
  language?: string,
  lookup?: LookupPlan,
  queryIndex = 0,
  minimum = 0,
): number {
  let score = 0;
  let matched = 0;
  let titleMatches = 0;
  for (const term of terms) {
    const inTitle = page.title.has(term);
    const frequency = page.frequencies.get(term) ?? 0;
    if (!inTitle && !frequency) continue;
    matched += 1;
    if (inTitle) titleMatches += 1;
    const bodyScore =
      Math.log1p(Math.min(frequency, 3)) / Math.sqrt(1 + page.words / 200);
    score += (bodyScore + (inTitle ? 4 : 0)) * weights.get(term)!;
  }
  if (lookup && !lookup.accepts(queryIndex, page.record, matched, titleMatches))
    return 0;
  if (lookup && !terms.length) return 1;
  if (!matched || matched < minimum) return 0;
  // A repeated heading alone is weak evidence for a broad topic. Give
  // matching text in a dated article the same weight as a focused heading.
  const bodyMatches = terms.filter((term) => page.frequencies.has(term)).length;
  const concentration =
    (titleMatches * titleMatches) / Math.max(1, page.title.size);
  const article = page.datedEntry && titleMatches > 0 ? bodyMatches : 0;
  if (bodyMatches) score += 8 * Math.max(concentration, article);
  if ([...page.title].join(" ") === terms.join(" ")) score += 6;
  if (language && language === page.language) score *= 1.15;
  return (score * matched) / terms.length;
}

function publishedTime(record: LightCachedDocument): number {
  const date = record.document.publishedAt ?? record.document.updatedAt;
  return date ? Date.parse(date) || 0 : 0;
}

function* snippetWindows(text: string) {
  const limit = WEB_LIMITS.upstreamSnippetChars;
  for (const paragraph of text.split(/\n+/u)) {
    // Long pages can put the only relevant passage far past the first 800 characters.
    for (let start = 0; start < paragraph.length; start += limit / 2) {
      const window = paragraph
        .slice(start, start + limit)
        .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "")
        .trim();
      if (window) yield window;
      if (start + limit >= paragraph.length) break;
    }
  }
}

function documentSnippet(
  terms: readonly string[],
  page: IndexedPage,
  minimum: number,
): string | undefined {
  const { text, title } = page.record.document;
  // Favor a passage adding distinct evidence to the title. Repeating a
  // heading cannot outvote the paragraph that supplies the missing terms.
  const missing = minimum
    ? terms.filter((term) => !page.title.has(term))
    : terms;
  const titleMatches = terms.length - missing.length;
  let snippet = "";
  let best = -1;
  let coverage = titleMatches;
  for (const window of snippetWindows(text)) {
    if (window === title) continue;
    const words = new Set(textTerms(window));
    const matches = terms.filter((term) => words.has(term)).length;
    const covered = titleMatches
      ? titleMatches + missing.filter((term) => words.has(term)).length
      : matches;
    if (covered < coverage || (covered === coverage && matches <= best))
      continue;
    snippet = window;
    best = matches;
    coverage = covered;
    if (matches === terms.length) return snippet;
  }
  if (coverage < minimum) return undefined;
  return snippet || title;
}

// Apply passage eligibility before pagination so weak pages never consume a
// result slot. Stop scanning once the requested page has been filled.
function selectPassages(
  ranked: readonly { page: IndexedPage }[],
  terms: readonly string[],
  minimum: number,
  offset: number,
  size: number,
) {
  const selected: { record: LightCachedDocument; snippet: string }[] = [];
  let skipped = 0;
  for (const { page } of ranked) {
    if (!minimum && skipped < offset) {
      skipped += 1;
      continue;
    }
    const snippet = documentSnippet(terms, page, minimum);
    if (snippet === undefined) continue;
    if (skipped < offset) {
      skipped += 1;
      continue;
    }
    selected.push({ record: page.record, snippet });
    if (selected.length === size) break;
  }
  return selected;
}

export function rankLightDocuments(
  queries: readonly string[],
  records: readonly LightCachedDocument[],
  options: SearchOptions = {},
  lookup?: LookupPlan,
  catalog?: CatalogSitePlan,
) {
  const byUrl = new Map(
    records.map((record) => [record.document.canonicalUrl, record]),
  );
  const perQuery = queries.map((query, index) => ({
    query,
    terms: queryTerms(lookup?.topics[index] ?? catalog?.topics[index] ?? query),
  }));
  const vocabulary = new Set(perQuery.flatMap(({ terms }) => terms));
  const counts = new Map<string, number>();
  const entries = datedFeedEntries(records);
  const pages = [...byUrl.values()]
    .filter((record) => matchesPageScope(record, options))
    .map((record) => indexPage(record, vocabulary, counts, entries));
  const weights = new Map(
    [...counts].map(([term, count]) => [
      term,
      1 + Math.log((pages.length + 1) / (count + 1)),
    ]),
  );
  const size = WEB_LIMITS.searchResultsPerQuery;
  const offset = (options.page ?? 0) * size;
  const results: QueryResult[] = perQuery.map(({ query, terms }, index) => {
    const scope = catalog?.scopes[index];
    const broad =
      !scope?.scoped &&
      !lookup &&
      !options.startUrls &&
      !options.includeDomains?.length;
    const siteOnly = !lookup && scope?.scoped && !terms.length;
    const minimum =
      broad && terms.length >= 3 ? Math.ceil(terms.length / 2) : 0;
    const language = preferredLanguage(query, options.language);
    const ranked = pages
      .filter(
        ({ record }) => !scope || scope.allowed(record.document.canonicalUrl),
      )
      .map((page) => ({
        page,
        score: siteOnly
          ? 1
          : scorePage(page, terms, weights, language, lookup, index, minimum),
      }))
      .filter(({ score }) => score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          publishedTime(b.page.record) - publishedTime(a.page.record) ||
          a.page.record.document.canonicalUrl.localeCompare(
            b.page.record.document.canonicalUrl,
          ),
      );
    const selected = selectPassages(ranked, terms, minimum, offset, size);
    const hits: SearchHit[] = selected.map(({ record, snippet }, index) => ({
      query,
      title: record.document.title || record.document.canonicalUrl,
      url: record.document.canonicalUrl,
      domain: new URL(record.document.canonicalUrl).hostname,
      snippet,
      rank: offset + index + 1,
      fetchedAt: record.fetchedAt,
      ...(record.document.publishedAt
        ? { publishedAt: record.document.publishedAt }
        : {}),
    }));
    return Object.freeze({ query, hits: Object.freeze(hits) });
  });
  const hits = fairSearchHits(results);
  const limit = options.discoveryOnly ? 0 : WEB_LIMITS.searchSourceFetches;
  const sourceFetches: SourceFetch[] = hits
    .slice(0, limit)
    .map((hit) => ({ hit, page: byUrl.get(hit.url)?.page }));
  return Object.freeze({
    results: Object.freeze(results),
    hits: Object.freeze(hits),
    sourceFetches: Object.freeze(sourceFetches),
  });
}
