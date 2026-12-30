import { matchesSearchDomain } from "../../search-options.js";
import type { SearchOptions } from "../../search-types.js";
import {
  countTermMatches,
  preferredLanguage,
  textTerms,
} from "../ranking/query-normalization.js";
import type { LightSource } from "./source-definition.js";

function eligibleSources(
  sources: readonly LightSource[],
  options: SearchOptions,
): readonly LightSource[] {
  if (!options.includeDomains?.length && !options.excludeDomains?.length)
    return sources;
  const exclusions = { excludeDomains: options.excludeDomains };
  const allowed = (url: string) => matchesSearchDomain(url, exclusions);
  const selected: LightSource[] = [];
  for (const source of sources) {
    // A publisher may host its feed on a separate origin from its articles.
    if (!source.allowedOrigins.some((url) => matchesSearchDomain(url, options)))
      continue;
    const entryUrls = source.entryUrls.filter(allowed);
    if (!entryUrls.length) continue;
    selected.push({
      ...source,
      entryUrls,
      allowedOrigins: source.allowedOrigins.filter(allowed),
    });
  }
  return selected;
}

function languagePreference(source: LightSource, language?: string): number {
  if (!language) return 0;
  return Number(
    source.languages.some(
      (value) => value.toLowerCase().split("-")[0] === language,
    ),
  );
}

function rankSources(
  query: string,
  sources: readonly LightSource[],
  language: string | undefined,
  limit: number,
): readonly LightSource[] {
  const preferred = preferredLanguage(query, language);
  const ranked = sources.map((source, index) => ({
    source,
    index,
    language: languagePreference(source, preferred),
    score: countTermMatches(
      query,
      [source.title, source.description, ...source.keywords].join(" "),
    ),
  }));
  const matches = ranked.filter(({ score }) => score > 0);
  if (!matches.length) return diverseSources(ranked, limit);
  return matches
    .sort(
      (a, b) =>
        b.score - a.score || b.language - a.language || a.index - b.index,
    )
    .map(({ source }) => source);
}

// Without a topic match, favor the requested language and cover different
// subjects before spending the budget on several similar publishers.
function diverseSources(
  ranked: readonly { source: LightSource; language: number }[],
  limit: number,
): readonly LightSource[] {
  const remaining = ranked.map(({ source, language }) => ({
    source,
    language,
    topics: new Set(textTerms(source.keywords.join(" "))),
  }));
  const order: LightSource[] = [];
  const covered = new Set<string>();
  while (remaining.length && order.length < limit) {
    const choices = remaining.map(({ source, language, topics }, index) => ({
      source,
      language,
      topics,
      index,
      overlap:
        [...topics].filter((topic) => covered.has(topic)).length /
        Math.max(1, topics.size),
    }));
    choices.sort(
      (a, b) =>
        b.language - a.language ||
        a.overlap - b.overlap ||
        a.source.id.localeCompare(b.source.id),
    );
    const next = choices[0]!;
    order.push(next.source);
    for (const topic of next.topics) covered.add(topic);
    remaining.splice(next.index, 1);
  }
  return order;
}

export function selectLightSources(
  queries: readonly string[],
  sources: readonly LightSource[],
  limit: number,
  options: SearchOptions = {},
  queryOptions?: readonly (SearchOptions | null)[],
): readonly LightSource[] {
  const eligible = eligibleSources(sources, options);
  const rankings = queries.map((query, index) => {
    const scope = queryOptions?.[index];
    // An invalid or contradictory site operator must never widen the query.
    if (scope === null) return [];
    const candidates = scope ? eligibleSources(eligible, scope) : eligible;
    return rankSources(query, candidates, options.language, limit);
  });
  const selected = new Map<string, LightSource>();
  for (let rank = 0; rank < eligible.length; rank += 1) {
    for (const ranking of rankings) {
      const item = ranking[rank];
      if (!item) continue;
      const previous = selected.get(item.id);
      if (!previous) {
        if (selected.size < limit) selected.set(item.id, item);
      } else if (previous !== item) {
        // A shared publisher may have different eligible hosts per query.
        // Merge only the admitted URLs, keeping one slot per publisher.
        selected.set(item.id, {
          ...previous,
          entryUrls: [...new Set([...previous.entryUrls, ...item.entryUrls])],
          allowedOrigins: [
            ...new Set([...previous.allowedOrigins, ...item.allowedOrigins]),
          ],
        });
      }
    }
  }
  return Object.freeze([...selected.values()]);
}
