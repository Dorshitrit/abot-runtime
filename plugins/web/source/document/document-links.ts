import { WEB_LIMITS } from "../limits.js";
import { resolveDiscoveryUrl } from "../light/discovery/candidate-values.js";

const MAX_LINKS = 128;
type DocumentLink = Readonly<{ url: string; title: string }>;
type LinkMap = Map<string, DocumentLink>;

/** Keep navigation available, but never let a long menu crowd out article links. */
export function collectDocumentLinks(
  documentUrl: string,
  shortLabel: (text: string) => string,
) {
  let base: string | undefined;
  let anchor:
    | { url: string; label: string; text: string[]; target: LinkMap }
    | undefined;
  const article: LinkMap = new Map();
  const other: LinkMap = new Map();
  return {
    start(
      name: string,
      attributes: Readonly<Record<string, string>>,
      primary: boolean,
    ) {
      if (name === "base" && !base)
        base = resolveDiscoveryUrl(attributes.href ?? "", documentUrl);
      if (name !== "a") return;
      const target = primary ? article : other;
      const href = attributes.href?.trim();
      if (!href || href.startsWith("#")) return;
      const url = resolveDiscoveryUrl(href, base ?? documentUrl);
      if (!url || url.length > WEB_LIMITS.upstreamUrlChars) return;
      // A thumbnail may precede a headline linking to the same URL.
      // Filling its empty label keeps the original position and link count.
      if (!primary && article.has(url)) return;
      const existing = target.get(url);
      if (existing?.title || (!existing && target.size >= MAX_LINKS)) return;
      anchor = { url, label: attributes.title ?? "", text: [], target };
    },
    append(text: string) {
      anchor?.text.push(text);
    },
    finish() {
      if (!anchor) return;
      const title =
        shortLabel(anchor.text.join("")) || shortLabel(anchor.label);
      if (anchor.target === article) other.delete(anchor.url);
      anchor.target.set(anchor.url, Object.freeze({ url: anchor.url, title }));
      anchor = undefined;
    },
    entries: () =>
      Object.freeze(
        [...article.values(), ...other.values()].slice(0, MAX_LINKS),
      ),
  };
}
