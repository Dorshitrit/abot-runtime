import { WebPluginError } from "../errors.js";
import type { LightConfig } from "./config.js";
import type { LightCachedDocument } from "./documents/document-cache.js";
import { normalizeStartUrl } from "./linked-controls.js";
import { rankLinkedSites } from "./ranking/linked-sites.js";
import { LIGHT_SOURCE_SET_ID } from "./sources/catalog.js";
import type { LightSource } from "./sources/source-definition.js";

function pageSource(url: string, id: string): LightSource {
  const page = new URL(url);
  return {
    id,
    title: page.hostname,
    description: "",
    keywords: [],
    languages: [],
    entryUrls: [page.href],
    allowedOrigins: [page.origin],
  };
}

function assertLinkedSearchAllowed(
  config: LightConfig,
  starts: readonly string[],
) {
  if (config.sourceSetId !== LIGHT_SOURCE_SET_ID) {
    throw new WebPluginError(
      "web_search_option_unsupported",
      "An explicit Light source list restricts discovery to the configured sites.",
    );
  }
  if (!starts.length || starts.length > 3) {
    throw new WebPluginError(
      "web_target_invalid",
      "Linked search requires one to three public HTTPS starting pages.",
    );
  }
}

// Each invocation owns its admissions. The catalog and other active searches
// must never inherit access to an origin discovered here.
export function createLinkedSearch(
  config: LightConfig,
  starts: readonly string[],
) {
  assertLinkedSearchAllowed(config, starts);
  const urls = [...new Set(starts.map(normalizeStartUrl))];
  const selected = urls.slice(
    0,
    Math.min(config.sourceLimit, config.maxCandidates),
  );
  const admitted = new Set(selected);
  let omitted = urls.length - selected.length;
  const sources = selected.map((url, i) => pageSource(url, `start-${i + 1}`));

  function discover(query: string, records: readonly LightCachedDocument[]) {
    // Caller order makes ties independent of network response timing.
    const order = sources.map((source) => source.id);
    const documents = [...records]
      .sort((a, b) => order.indexOf(a.sourceId) - order.indexOf(b.sourceId))
      .map(({ document }) => document);
    const ranked = rankLinkedSites(query, urls, documents);
    const maxLinks = Math.min(4, config.maxCandidates - admitted.size);
    const links = config.maxDepth ? ranked.slice(0, maxLinks) : [];
    omitted += ranked.length - links.length;
    return links;
  }

  return {
    sources,
    discover,
    admits: (url: URL) => admitted.has(url.href),
    omitted: () => omitted,
  };
}

export type LinkedSearch = ReturnType<typeof createLinkedSearch>;
