import { boundText, sanitizeJsonText } from "../../../src/plugin-sdk/index.js";
import { extractHtmlDocument } from "./document/html-document.js";
import { readDocumentText } from "./document/read-text.js";
import { WEB_LIMITS } from "./limits.js";
import type { PublicHttpResponse } from "./public-http.js";

const DOCUMENT_TEXT_CHARS = 150_000;

export type FetchedPage = Readonly<{
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string;
  text: string;
  bytesRead: number;
  partialContent: boolean;
}>;

export type ResearchPage = FetchedPage &
  Readonly<{
    links: readonly Readonly<{ url: string; title: string }>[];
    fetchedAt: string;
    publishedAt?: string;
    updatedAt?: string;
    textTruncated: boolean;
  }>;

function extractPage(response: PublicHttpResponse, mode: "page" | "document") {
  const detailed = mode === "document";
  const maxChars = detailed ? DOCUMENT_TEXT_CHARS : WEB_LIMITS.pageOutputChars;
  const { contentType, text, isHtml } = readDocumentText(response);
  const html = isHtml
    ? extractHtmlDocument(text, detailed ? response.finalUrl : undefined)
    : undefined;
  const source = html?.text ?? text.trim();
  const marker = detailed ? "" : "\n[content truncated]";
  const cut = maxChars - marker.length;
  const splitsPair =
    source.length > maxChars && /[\uD800-\uDBFF]/u.test(source.charAt(cut - 1));
  const bounded = boundText(source, {
    maxChars: splitsPair ? maxChars - 1 : maxChars,
    marker,
  });
  const textTruncated = bounded.metadata.truncated || !!html?.truncated;
  const page: FetchedPage = Object.freeze({
    requestedUrl: response.requestedUrl,
    finalUrl: response.finalUrl,
    status: response.status,
    contentType,
    title: html?.title ?? "",
    text: sanitizeJsonText(bounded.text),
    bytesRead: response.bytesRead,
    partialContent:
      response.partialContent || response.status === 206 || textTruncated,
  });
  return { page, html, textTruncated };
}

/** Receives a size-bounded response with transport compression already decoded. */
export function extractFetchedPage(response: PublicHttpResponse): FetchedPage {
  return extractPage(response, "page").page;
}

export function extractResearchPage(
  response: PublicHttpResponse,
): ResearchPage {
  const fetchedAt = new Date().toISOString();
  const { page, html, textTruncated } = extractPage(response, "document");
  return Object.freeze({
    ...page,
    fetchedAt,
    textTruncated,
    links: html?.links ?? Object.freeze([]),
    ...(html?.publishedAt ? { publishedAt: html.publishedAt } : {}),
    ...(html?.updatedAt ? { updatedAt: html.updatedAt } : {}),
  });
}
