import { WEB_LIMITS } from "../../limits.js";
import type { DiscoveryCandidate } from "../documents/document-contract.js";
import {
  boundedDiscoveryText,
  resolveDiscoveryUrl,
} from "./candidate-values.js";
import {
  descendants,
  elementText,
  localName,
  type MarkupElement,
} from "./markup-tree.js";
import { readOriginDates } from "./origin-dates.js";
import { linkedAnchor, hasHiddenAncestor } from "./linked-anchors.js";
import {
  readHtmlRobotsDirectives,
  type HtmlRobotsDirectives,
} from "./html-robots-directives.js";

export type HtmlDiscovery = Readonly<{
  links: readonly DiscoveryCandidate[];
  partial: boolean;
  noIndex: boolean;
  publishedAt?: string;
  updatedAt?: string;
}>;

function relationTokens(element: MarkupElement): readonly string[] {
  return (element.attributes.rel ?? "").toLowerCase().split(/\s+/u);
}

function isFeedAdvertisement(element: MarkupElement): boolean {
  if (localName(element) !== "link") return false;
  if (!relationTokens(element).includes("alternate")) return false;
  return ["application/rss+xml", "application/atom+xml"].includes(
    (element.attributes.type ?? "").toLowerCase().split(";", 1)[0]!.trim(),
  );
}

function catalogLink(
  element: MarkupElement,
  base: string,
): DiscoveryCandidate | undefined {
  const isFeed = isFeedAdvertisement(element);
  if (!isFeed && localName(element) !== "a") return undefined;
  if (relationTokens(element).includes("nofollow")) return undefined;
  const url = resolveDiscoveryUrl(element.attributes.href ?? "", base);
  if (!url) return undefined;
  return {
    url,
    title: boundedDiscoveryText(
      element.attributes.title ?? elementText(element),
      180,
    ),
    kind: isFeed ? "feed" : "page",
  };
}

function discoveryBase(
  elements: readonly MarkupElement[],
  documentUrl: string,
  linkedSearch: boolean,
): string {
  const base = elements.find((element) => {
    if (localName(element) !== "base") return false;
    if (!element.attributes.href) return false;
    return !linkedSearch || !hasHiddenAncestor(element);
  });
  const href = base?.attributes.href;
  if (!href) return documentUrl;
  const resolved = resolveDiscoveryUrl(href, documentUrl);
  if (!linkedSearch) return resolved ?? documentUrl;
  // A blocked or oversized base must not retarget links to the publisher.
  if (!resolved || resolved.length > WEB_LIMITS.upstreamUrlChars) return "";
  return resolved;
}

export function discoverHtmlLinks(
  root: MarkupElement,
  documentUrl: string,
  maxCandidates: number,
  linkedRules?: HtmlRobotsDirectives,
): HtmlDiscovery {
  const elements = descendants(root);
  const base = discoveryBase(elements, documentUrl, !!linkedRules);
  const candidateFor = linkedRules ? linkedAnchor : catalogLink;
  const links: DiscoveryCandidate[] = [];
  const seen = new Set<string>();
  let partial = false;
  const robots = readHtmlRobotsDirectives(elements);
  const noFollow = robots.noFollow || linkedRules?.noFollow;
  for (const element of elements) {
    if (noFollow) break;
    const candidate = candidateFor(element, base);
    if (!candidate || seen.has(candidate.url)) continue;
    if (links.length >= maxCandidates) {
      partial = true;
      break;
    }
    seen.add(candidate.url);
    links.push(Object.freeze(candidate));
  }
  return Object.freeze({
    links: Object.freeze(links),
    partial,
    noIndex: robots.noIndex || !!linkedRules?.noIndex,
    ...readOriginDates(elements),
  });
}
