import { mapWithConcurrency } from "./concurrency.js";
import {
  extractFetchedPage,
  extractResearchPage,
  type FetchedPage,
  type ResearchPage,
} from "./content.js";
import { isWebPluginError, WebPluginError } from "./errors.js";
import { decodeLightResponse } from "./light/documents/response-decoding.js";
import { WEB_LIMITS } from "./limits.js";
import type { PublicHttpClient } from "./public-http.js";

const PAGE_HEADERS = Object.freeze({
  Accept:
    "text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,application/xml;q=0.8,text/xml;q=0.8",
});

export type FetchOutcome =
  | Readonly<{ url: string; page: FetchedPage }>
  | Readonly<{ url: string; errorCode: string; error: string }>;

export type WebFetchService = Readonly<{
  fetchDocument(url: string, abortSignal?: AbortSignal): Promise<ResearchPage>;
  fetchPage(url: string, abortSignal?: AbortSignal): Promise<FetchedPage>;
  fetchBatch(
    urls: readonly string[],
    abortSignal?: AbortSignal,
  ): Promise<readonly FetchOutcome[]>;
}>;

function assertActive(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new WebPluginError(
      "web_request_aborted",
      "The web request was aborted.",
    );
}

function failedFetch(url: string, error: unknown): FetchOutcome {
  if (!isWebPluginError(error))
    return Object.freeze({
      url,
      errorCode: "web_response_invalid",
      error: "The source page could not be fetched.",
    });
  if (error.code === "web_request_aborted") throw error;
  return Object.freeze({ url, errorCode: error.code, error: error.message });
}

export function createWebFetchService(
  httpClient: PublicHttpClient,
): WebFetchService {
  const retrieve = async (url: string, abortSignal?: AbortSignal) => {
    assertActive(abortSignal);
    const response = await httpClient.get({
      url,
      headers: PAGE_HEADERS,
      maxBytes: WEB_LIMITS.responseBytes,
      maxRedirects: WEB_LIMITS.redirects,
      timeoutMs: WEB_LIMITS.requestTimeoutMs,
      ...(abortSignal ? { abortSignal } : {}),
    });
    assertActive(abortSignal);
    if (response.status < 200 || response.status >= 300) {
      throw new WebPluginError(
        "web_fetch_http_error",
        `The public web server returned HTTP ${response.status}.`,
      );
    }
    const decoded = decodeLightResponse(response, WEB_LIMITS.responseBytes);
    return { ...decoded, bytesRead: response.bytesRead };
  };
  const fetchPage = async (url: string, abortSignal?: AbortSignal) =>
    extractFetchedPage(await retrieve(url, abortSignal));

  async function fetchBatch(
    urls: readonly string[],
    abortSignal?: AbortSignal,
  ) {
    const outcomes = await mapWithConcurrency(
      urls,
      WEB_LIMITS.fetchConcurrency,
      async (url): Promise<FetchOutcome> => {
        try {
          return Object.freeze({
            url,
            page: await fetchPage(url, abortSignal),
          });
        } catch (error) {
          // Keep a transport failure that settled before a concurrent stop.
          if (abortSignal?.aborted && isWebPluginError(error)) throw error;
          return failedFetch(url, error);
        }
      },
    );
    assertActive(abortSignal);
    return outcomes;
  }

  return Object.freeze({
    fetchPage,
    fetchBatch,
    fetchDocument: async (url, abortSignal) =>
      extractResearchPage(await retrieve(url, abortSignal)),
  });
}
