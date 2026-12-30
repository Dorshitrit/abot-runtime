import { WEB_LIMITS } from "../../limits.js";
import type { LightDocument } from "../documents/document-contract.js";
import { queryTerms, textTerms } from "./query-normalization.js";

export type LinkedSite = Readonly<{
  url: string;
  linkedFrom: string;
  title: string;
}>;

function siteKey(url: URL): string {
  return url.hostname.replace(/\.$/u, "");
}

function isExternalArticle(url: URL, starts: ReadonlySet<string>): boolean {
  if (url.protocol !== "https:" || url.port) return false;
  if (url.href.length > WEB_LIMITS.searchResultUrlChars) return false;
  return !starts.has(siteKey(url));
}

function isStrongerMatch(score: number, previous?: { score: number }): boolean {
  return score > (previous?.score ?? 0);
}

function readablePath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

// Prefer descriptive anchor text. A keyword in a tracker or query string
// alone must never qualify a destination for a network request.
function relevance(terms: readonly string[], title: string, url: URL) {
  const label = new Set(textTerms(title));
  const path = new Set(textTerms(readablePath(url)));
  let score = 0;
  for (const term of terms) {
    if (label.has(term)) score += 3;
    if (path.has(term)) score += 1;
  }
  return score;
}

export function rankLinkedSites(
  query: string,
  startUrls: readonly string[],
  documents: readonly LightDocument[],
): readonly LinkedSite[] {
  const terms = queryTerms(query);
  const starts = new Set(startUrls.map((url) => siteKey(new URL(url))));
  const sites = new Map<string, { site: LinkedSite; score: number }>();
  for (const document of documents) {
    if (document.kind !== "page") continue;
    collectFromPage(document);
  }
  return [...sites.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ site }) => site);

  function collectFromPage(document: LightDocument) {
    for (const link of document.links) {
      if (link.kind !== "page" || !link.title) continue;
      const url = new URL(link.url);
      if (!isExternalArticle(url, starts)) continue;
      const score = relevance(terms, link.title, url);
      const key = siteKey(url);
      if (!isStrongerMatch(score, sites.get(key))) continue;
      const site = {
        url: url.href,
        linkedFrom: document.canonicalUrl,
        title: link.title,
      };
      sites.set(key, { site, score });
    }
  }
}
