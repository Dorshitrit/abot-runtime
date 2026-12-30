import { hiddenElement } from "../../document/hidden-element.js";
import { WEB_LIMITS } from "../../limits.js";
import type { DiscoveryCandidate } from "../documents/document-contract.js";
import {
  boundedDiscoveryText,
  resolveDiscoveryUrl,
} from "./candidate-values.js";
import type { MarkupElement } from "./markup-tree.js";

const EXCLUDED_RELATIONS = new Set([
  "alternate",
  "nofollow",
  "sponsored",
  "ugc",
  "sitemap",
]);
const FEED_TYPES = new Set([
  "application/rss+xml",
  "application/atom+xml",
  "application/feed+json",
]);

function hiddenMarkup(element: MarkupElement): boolean {
  return hiddenElement(element.name, element.attributes);
}

export function hasHiddenAncestor(element: MarkupElement): boolean {
  for (let node = element.parent; node; node = node.parent) {
    if (node.name === "head" && element.name === "a") return true;
    if (hiddenMarkup(node)) return true;
  }
  return false;
}

function excludedAnchor(element: MarkupElement): boolean {
  if (element.name !== "a") return true;
  if (hiddenMarkup(element)) return true;
  if (hasHiddenAncestor(element)) return true;
  const type = element.attributes.type?.split(";", 1)[0]?.trim().toLowerCase();
  if (type && FEED_TYPES.has(type)) return true;
  const relations = element.attributes.rel?.toLowerCase().split(/\s+/u) ?? [];
  return relations.some((rel) => EXCLUDED_RELATIONS.has(rel));
}

function visibleText(node: MarkupElement | string): string {
  if (typeof node === "string") return node;
  if (hiddenMarkup(node)) return "";
  if (node.name === "br") return " ";
  return node.children.map(visibleText).join("");
}

/** Only link text visible in the source qualifies, never metadata or a URL guess. */
export function linkedAnchor(
  element: MarkupElement,
  base: string,
): DiscoveryCandidate | undefined {
  if (excludedAnchor(element)) return undefined;
  const href = element.attributes.href?.trim();
  if (!href || href.startsWith("#")) return undefined;
  // Without an admitted base only self-contained, absolute links resolve.
  const url = resolveDiscoveryUrl(href, base || href);
  if (!url || url.length > WEB_LIMITS.upstreamUrlChars) return undefined;
  const title = boundedDiscoveryText(
    visibleText(element),
    WEB_LIMITS.upstreamTitleChars,
  );
  if (!title) return undefined;
  return { url, title, kind: "page" };
}
