import { matchesSearchDate } from "../../search-dates.js";
import { matchesSearchDomain } from "../../search-options.js";
import type { SearchOptions } from "../../search-types.js";
import type {
  DiscoveryCandidate,
  LightDocument,
} from "../documents/document-contract.js";
import { normalizeStartUrl } from "../linked-controls.js";
import type { LinkedSite } from "./linked-sites.js";
import {
  preferredLanguage,
  queryTerms,
  textTerms,
} from "./query-normalization.js";

const MAX_PER_HOST = 2;

type Anchor = Readonly<{
  site: LinkedSite;
  label: ReadonlySet<string>;
  publisher: ReadonlySet<string>;
  host: ReadonlySet<string>;
  path: ReadonlySet<string>;
}>;

function linkIdentity(raw: string): URL {
  const url = new URL(raw);
  url.hostname = url.hostname.replace(/\.$/u, "");
  url.hash = "";
  return url;
}

function lookupDestination(raw: string): string | undefined {
  try {
    return normalizeStartUrl(raw);
  } catch {
    return undefined;
  }
}

// Fold common English suffixes only for navigation. Never use these
// approximations to qualify a retrieved page or as evidence of a fact.
function navigationTerm(word: string) {
  return word.replace(/^([a-z]{5,}?)(?:ations?|ing|ed|s)$/u, "$1");
}

function pathTerms(path: string): ReadonlySet<string> {
  try {
    return new Set(textTerms(decodeURIComponent(path)).map(navigationTerm));
  } catch {
    return new Set();
  }
}

function indexAnchor(
  link: DiscoveryCandidate,
  linkedFrom: string,
  publisher: ReadonlySet<string>,
  visited: ReadonlySet<string>,
  options: SearchOptions,
): Anchor | undefined {
  if (link.kind !== "page") return;
  const url = lookupDestination(link.url);
  if (!url) return;
  if (!matchesSearchDomain(url, options)) return;
  const target = linkIdentity(url);
  if (visited.has(target.href)) return;
  const label = new Set(textTerms(link.title).map(navigationTerm));
  if (!label.size) return;
  return {
    site: { url, linkedFrom, title: link.title },
    label,
    publisher,
    host: new Set(textTerms(target.hostname).map(navigationTerm)),
    path: pathTerms(target.pathname),
  };
}

function indexAnchors(
  starts: readonly string[],
  documents: readonly LightDocument[],
  options: SearchOptions,
): Anchor[] {
  const visited = new Set(starts.map((url) => linkIdentity(url).href));
  for (const doc of documents) visited.add(linkIdentity(doc.canonicalUrl).href);

  const anchors: Anchor[] = [];
  for (const doc of documents) {
    if (doc.kind !== "page") continue;
    const publisher = new Set(
      textTerms(new URL(doc.canonicalUrl).hostname).map(navigationTerm),
    );
    for (const link of doc.links) {
      const anchor = indexAnchor(
        link,
        doc.canonicalUrl,
        publisher,
        visited,
        options,
      );
      if (anchor) anchors.push(anchor);
    }
  }
  return anchors;
}

function scoreAnchor(
  anchor: Anchor,
  terms: readonly string[],
  broad: boolean,
  language?: string,
) {
  let matched = 0;
  let labeled = 0;
  let onHost = false;
  let exactNavigation = false;
  const specific = terms.filter((term) => !anchor.publisher.has(term));
  const relevant = specific.length ? specific : terms;
  for (const term of relevant) {
    const visible = anchor.label.has(term);
    if (visible) labeled++;
    // A short navigation label repeated by the path can be the action
    // sought in a long query, even if the rest describes the publisher.
    if (
      !broad &&
      visible &&
      anchor.label.size === 1 &&
      term.length >= 5 &&
      anchor.path.has(term)
    )
      exactNavigation = true;
    if (visible && anchor.host.has(term)) onHost = true;
    if (visible || anchor.path.has(term)) matched++;
  }
  if (!matched) return 0;
  if (broad && matched < Math.ceil(terms.length / 2)) return 0;
  if (relevant.length >= 4 && matched < 2 && !exactNavigation) return 0;
  // Distinct terms first, then visible matches. Language only breaks ties.
  const sameLanguage =
    language && preferredLanguage(anchor.site.title) === language;
  return (
    matched * (terms.length + 1) +
    labeled +
    (onHost ? 0.5 : 0) +
    (sameLanguage ? 0.25 : 0)
  );
}

function rankQuery(
  query: string,
  anchors: readonly Anchor[],
  broad: boolean,
  language?: string,
) {
  const terms = [...new Set(queryTerms(query).map(navigationTerm))];
  const preferred = preferredLanguage(query, language);
  return anchors
    .map((anchor) => ({
      anchor,
      score: scoreAnchor(anchor, terms, broad, preferred),
    }))
    .filter((item) => item.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.anchor.site.url.localeCompare(b.anchor.site.url, "en") ||
        a.anchor.site.linkedFrom.localeCompare(
          b.anchor.site.linkedFrom,
          "en",
        ) ||
        a.anchor.site.title.localeCompare(b.anchor.site.title, "en"),
    )
    .map(({ anchor }) => anchor.site);
}

/** Callers project only visible, followable anchors into document.links. */
export function rankLookupLinks(
  queries: readonly string[],
  starts: readonly string[],
  documents: readonly LightDocument[],
  options: SearchOptions,
  broad = false,
): readonly LinkedSite[] {
  if ((options.page ?? 0) > 0) return [];
  // An unopened destination has no verified publication date.
  if (!matchesSearchDate(undefined, options)) return [];
  const anchors = indexAnchors(starts, documents, options);
  return mergeLookupLinks(
    queries.map((query) => rankQuery(query, anchors, broad, options.language)),
  );
}

/** Apply the same host cap and URL identity across separately scoped queries. */
export function mergeLookupLinks(
  ranked: readonly (readonly LinkedSite[])[],
): readonly LinkedSite[] {
  const queues = ranked.map((list) => [...list].reverse());
  const selected = new Map<string, LinkedSite>();
  const hosts = new Map<string, number>();
  // Rotate through the queries before the caller applies its shared lead cap.
  while (queues.some((queue) => queue.length)) {
    queues.forEach(selectNextLead);
  }
  return Object.freeze([...selected.values()]);

  function selectNextLead(queue: LinkedSite[]) {
    while (queue.length) {
      const lead = queue.pop()!;
      const target = linkIdentity(lead.url);
      if (selected.has(target.href)) continue;
      const count = hosts.get(target.hostname) ?? 0;
      if (count >= MAX_PER_HOST) continue;
      hosts.set(target.hostname, count + 1);
      selected.set(target.href, lead);
      return;
    }
  }
}
