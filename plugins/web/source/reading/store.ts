import { randomBytes } from "node:crypto";
import type { ToolRequestPreparationContext } from "../../../../src/plugin-sdk/index.js";
import type { ResearchPage } from "../content.js";
import { WebPluginError } from "../errors.js";
import type { WebFetchService } from "../fetch-service.js";
import { WEB_LIMITS } from "../limits.js";
import { parsePublicHttpUrl } from "../network-policy.js";

const STATE_KEY = "web.reading.v1";
const MAX_SOURCES = 512;
const MAX_DOCUMENTS = 32;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const REF = /^w_[A-Za-z0-9_-]{10}$/;
export type OpenDocument = Readonly<{
  source: string;
  page: ResearchPage;
  lines: readonly string[];
  /** Zero-based line indices continuing the previous row without a source newline. */
  continuations: ReadonlySet<number>;
}>;

function invalidReference(): never {
  throw new WebPluginError(
    "web_reference_invalid",
    "Unknown or expired web source. Use a source ID from this request or open the exact original URL.",
  );
}

function limitReached(): never {
  throw new WebPluginError(
    "web_document_limit",
    "This request has reached its web document storage limit.",
  );
}

function publicUrl(value: string): string {
  const url = parsePublicHttpUrl(value);
  url.hash = "";
  if (url.href.length > WEB_LIMITS.upstreamUrlChars)
    throw new WebPluginError(
      "web_target_invalid",
      "The URL exceeds the public page limit.",
    );
  return url.href;
}

function documentLines(text: string) {
  const result: string[] = [];
  const continuations = new Set<number>();
  for (const original of text.split(/\r?\n/u)) {
    if (!original.trim()) continue;
    // Stable, independently addressable lines, including minified text and long tables.
    let start = 0;
    while (start < original.length) {
      let end = Math.min(original.length, start + 640);
      if (end < original.length && /[\uD800-\uDBFF]/u.test(original[end - 1]!))
        end--;
      if (start > 0) continuations.add(result.length);
      result.push(original.slice(start, end));
      start = end;
    }
  }
  return { lines: Object.freeze(result), continuations };
}

function validatePage(page: ResearchPage, url: string) {
  if (
    !page ||
    typeof page.text !== "string" ||
    !page.text.trim() ||
    page.text.length > 150_000 ||
    typeof page.title !== "string" ||
    typeof page.requestedUrl !== "string" ||
    publicUrl(page.requestedUrl) !== url ||
    typeof page.finalUrl !== "string" ||
    !publicUrl(page.finalUrl) ||
    typeof page.fetchedAt !== "string" ||
    !Number.isFinite(Date.parse(page.fetchedAt)) ||
    typeof page.partialContent !== "boolean" ||
    !Array.isArray(page.links) ||
    page.links.length > 128
  )
    invalidReference();
  for (const link of page.links) {
    if (
      !link ||
      typeof link.title !== "string" ||
      typeof link.url !== "string" ||
      !publicUrl(link.url)
    )
      invalidReference();
  }
}

/** A single prepared request owns every ID. No URL is inferred from an unknown reference. */
export function createReadingStore(
  owner: string,
  preparation: ToolRequestPreparationContext,
  fetch: WebFetchService,
) {
  const byId = new Map<string, string>();
  const byUrl = new Map<string, string>();
  const pages = new Map<string, OpenDocument>();
  let registered = false;
  let disposed = false;
  let bytes = 0;

  function dispose() {
    disposed = true;
    byId.clear();
    byUrl.clear();
    pages.clear();
  }
  function bindState() {
    if (disposed) invalidReference();
    if (registered) return;
    preparation.requestState?.register(STATE_KEY, {
      snapshot: () => ({
        owner,
        entries: Array.from(byId, ([source, url]) => {
          const page = pages.get(source)?.page;
          return page ? { source, url, page } : { source, url };
        }),
      }),
      dispose,
    });
    registered = true;
  }
  function reference(raw: string): string {
    const url = publicUrl(raw);
    bindState();
    const previous = byUrl.get(url);
    if (previous) return previous;
    if (byId.size >= MAX_SOURCES) limitReached();
    let source: string;
    do {
      source = "w_" + randomBytes(7).toString("base64url");
    } while (byId.has(source));
    byId.set(source, url);
    byUrl.set(url, source);
    return source;
  }

  function addPage(source: string, page: ResearchPage): OpenDocument {
    if (disposed || !byId.has(source)) invalidReference();
    const previous = pages.get(source);
    if (previous) return previous;
    if (!page.text.trim())
      throw new WebPluginError(
        "web_document_empty",
        "No readable text was found on the page.",
      );
    validatePage(page, byId.get(source)!);
    const weight = Buffer.byteLength(JSON.stringify(page));
    if (pages.size >= MAX_DOCUMENTS || bytes + weight > MAX_PAGE_BYTES)
      limitReached();
    const record = Object.freeze({ source, page, ...documentLines(page.text) });
    bytes += weight;
    pages.set(source, record);
    return record;
  }

  function restore(state: unknown) {
    const data = state as { owner?: unknown; entries?: unknown };
    if (
      !data ||
      data.owner !== owner ||
      !Array.isArray(data.entries) ||
      data.entries.length > MAX_SOURCES
    )
      invalidReference();
    for (const entry of data.entries) {
      if (
        !entry ||
        typeof entry.source !== "string" ||
        !REF.test(entry.source) ||
        typeof entry.url !== "string" ||
        publicUrl(entry.url) !== entry.url ||
        byId.has(entry.source) ||
        byUrl.has(entry.url)
      )
        invalidReference();
      byId.set(entry.source, entry.url);
      byUrl.set(entry.url, entry.source);
      if (entry.page !== undefined) {
        validatePage(entry.page, entry.url);
        addPage(entry.source, entry.page);
      }
    }
    bindState();
  }

  function resolveTarget(target: string) {
    if (REF.test(target)) return byId.get(target) ?? invalidReference();
    if (!/^https?:\/\//i.test(target)) return invalidReference();
    return publicUrl(target);
  }
  const saved = preparation.requestState?.read(STATE_KEY);
  if (saved !== undefined) restore(saved);
  return {
    reference,
    resolveTarget,
    read(source: string) {
      return pages.get(source) ?? invalidReference();
    },
    async open(target: string, signal?: AbortSignal) {
      const url = resolveTarget(target);
      const source = reference(url);
      const cached = pages.get(source);
      if (cached) return cached;
      if (pages.size >= MAX_DOCUMENTS) return limitReached();
      const page = await fetch.fetchDocument(url, signal);
      return addPage(source, page);
    },
  };
}

export type ReadingStore = ReturnType<typeof createReadingStore>;
