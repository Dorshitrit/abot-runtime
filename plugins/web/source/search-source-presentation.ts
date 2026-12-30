import { WEB_LIMITS } from "./limits.js";
import {
  renderLightSourceFreshness,
  type LightSearchMetadata,
} from "./light/search-metadata.js";
import {
  quotedWindow,
  type QuotedWindow,
} from "./search-output/quoted-window.js";
import type { SearchHit, SourceFetch } from "./search-types.js";
import { renderSourceBlock } from "./source-output-receipts.js";
import { quoteUntrusted } from "./untrusted-text.js";

export type SearchSourceDisplay = Readonly<{
  queryIds?: readonly string[];
  reference?: string;
  snippetChars?: number;
  contentChars?: number;
}>;

function sourceRetrieval(source?: SourceFetch) {
  if (source?.page) return "retrieved" as const;
  if (source?.error || source?.errorCode) return "failed" as const;
  return "not_attempted" as const;
}

function appendEvidence(
  lines: string[],
  kind: "snippet" | "content",
  window: QuotedWindow,
) {
  if (!window.text.trim()) return;
  const label = kind === "content" ? "FETCHED SOURCE" : "SEARCH SNIPPET";
  const line = lines.length + 1;
  lines.push(
    `   BEGIN UNTRUSTED ${label}`,
    `   ${kind}_json: ${quoteUntrusted(window.text)}`,
    `   END UNTRUSTED ${label}`,
  );
  if (window.truncated) lines.push(`   ${kind}_truncated: yes`);
  return { line, ...window };
}

function sourceDates(hit: SearchHit, lightSearch?: LightSearchMetadata) {
  if (lightSearch) return renderLightSourceFreshness(hit.url, lightSearch);
  const lines: string[] = [];
  if (hit.providerDate)
    lines.push(`   provider_date_json: ${quoteUntrusted(hit.providerDate)}`);
  if (hit.publishedAt)
    lines.push(`   published_at_json: ${quoteUntrusted(hit.publishedAt)}`);
  if (hit.fetchedAt)
    lines.push(`   fetched_at_json: ${quoteUntrusted(hit.fetchedAt)}`);
  return lines;
}

/** A source is emitted atomically. An optional page is distinct from the provider snippet. */
export function renderSearchSource(
  hit: SearchHit,
  source?: SourceFetch,
  lightSearch?: LightSearchMetadata,
  retrievalSource: SourceFetch | undefined = source,
  display: SearchSourceDisplay = {},
) {
  const retrieval = sourceRetrieval(retrievalSource);
  const title = quotedWindow(hit.title, WEB_LIMITS.upstreamTitleChars);
  const lines = [
    `queries: ${display.queryIds?.join(",") ?? "Q1"} retrieval: ${retrieval}`,
    `   title_json: ${quoteUntrusted(title.text)}`,
    `   url_json: ${quoteUntrusted(hit.url)}`,
    ...sourceDates(hit, lightSearch),
  ];
  if (title.truncated) lines.push("   title_truncated: yes");
  if (display.reference)
    lines.push(`   source_id_json: ${quoteUntrusted(display.reference)}`);
  const snippet = appendEvidence(
    lines,
    "snippet",
    quotedWindow(
      hit.snippet,
      display.snippetChars ?? WEB_LIMITS.upstreamSnippetChars,
    ),
  );
  const page = source?.page;
  const body = quotedWindow(
    page?.text.trim() ?? "",
    display.contentChars ?? WEB_LIMITS.sourceOutputChars,
  );
  const content = appendEvidence(lines, "content", {
    text: body.text,
    truncated: body.truncated || !!page?.partialContent,
  });
  const error = quotedWindow(
    retrievalSource?.error ?? retrievalSource?.errorCode ?? "",
    256,
  );
  if (error.text)
    lines.push(
      `   error_json: ${quoteUntrusted(`Source fetch failed: ${error.text}`)}`,
    );
  if (error.truncated) lines.push("   error_truncated: yes");
  const url = retrievalSource?.page?.finalUrl ?? hit.url;
  const requestedUrl = retrievalSource?.page?.requestedUrl ?? hit.url;
  const block = renderSourceBlock({
    source: {
      url,
      ...(requestedUrl !== url ? { requestedUrl } : {}),
      title: hit.title,
      retrieval,
    },
    lines,
    referenceLine: 2,
    snippet,
    content,
  });
  return {
    ...block,
    bodyText: content?.text,
    clipped:
      title.truncated ||
      !!snippet?.truncated ||
      body.truncated ||
      error.truncated,
  };
}
