import { boundText, sanitizeJsonText } from "../../../src/plugin-sdk/index.js";

import {
  WebPluginError,
  isWebPluginError,
  type WebPluginErrorCode,
} from "./errors.js";
import { WEB_LIMITS } from "./limits.js";
import { parsePublicHttpUrl } from "./network-policy.js";
import type { PublicHttpClient, PublicHttpResponse } from "./public-http.js";
import { matchesSearchDate, normalizeSearchTimestamp } from "./search-dates.js";
import { matchesSearchDomain } from "./search-options.js";
import type { QueryResult, SearchHit, SearchOptions } from "./search-types.js";

const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

// Brave Web Search query parameters SearchCountry and SearchLanguage.
// https://api-dashboard.search.brave.com/api-reference/web/search/get
// The x-loc-country header uses a different list.
const COUNTRIES = new Set(
  "AR AU AT BE BR CA CL DK FI FR DE GR HK IN ID IT JP KR MY MX NL NZ NO CN PL PT PH RU SA ZA ES SE CH TW TR GB US ALL".split(
    " ",
  ),
);
const LANGUAGES = new Set(
  "ar eu bn bg ca zh-hans zh-hant hr cs da nl en en-gb et fi fr gl de el gu he hi hu is it ja jp kn ko lv lt ms ml mr nb pl pt-br pt-pt pa ro ru sr sk sl es sv ta te th tr uk vi".split(
    " ",
  ),
);

/** Resolve already validated codes once for all queries in this search. */
export function resolveBraveFilters(requested: SearchOptions) {
  const notices: string[] = [];
  let { country, language } = requested;
  if (country && !COUNTRIES.has(country)) {
    notices.push(
      `Brave country ${country} is unsupported. Searched worldwide (ALL).`,
    );
    country = "ALL";
  }
  if (language && !LANGUAGES.has(language)) {
    notices.push(
      `Brave language ${language} is unsupported. Language filter omitted. Brave defaults to English.`,
    );
    language = undefined;
  }
  return {
    options: { ...requested, country, language },
    notices: Object.freeze(notices),
  };
}

type BraveWebResult = Readonly<{
  title?: unknown;
  url?: unknown;
  description?: unknown;
  snippet?: unknown;
  page_age?: unknown;
}>;

export type BraveClient = Readonly<{
  searchOne(
    query: string,
    queryIndex: number,
    abortSignal: AbortSignal,
    options?: SearchOptions,
  ): Promise<QueryResult>;
}>;

function stringValue(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return boundText(sanitizeJsonText(value).trim(), {
    maxChars,
    marker: "...",
  }).text;
}

function responseHeader(response: PublicHttpResponse, name: string): string {
  const raw = response.headers[name];
  return (Array.isArray(raw) ? raw[0] : raw) ?? "";
}

function assertJsonResponse(response: PublicHttpResponse): void {
  const contentType = responseHeader(response, "content-type").toLowerCase();
  const contentEncoding = responseHeader(response, "content-encoding")
    .trim()
    .toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    throw new WebPluginError(
      "web_search_response_invalid",
      "Brave Search returned an unsupported response encoding.",
    );
  }
  if (!contentType.includes("application/json")) {
    throw new WebPluginError(
      "web_search_response_invalid",
      "Brave Search returned a non-JSON response.",
    );
  }
  if (response.partialContent) {
    throw new WebPluginError(
      "web_search_response_invalid",
      "Brave Search returned an oversized response.",
    );
  }
}

/** A provider date is a discovery signal, not a publisher assertion.
 * An offset-less timestamp supplies only a calendar day; never parse it
 * using the host's local time zone. */
function providerDateLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 100) return undefined;
  const value = raw.trim();
  const timestamp = normalizeSearchTimestamp(value);
  if (timestamp) return timestamp.slice(0, 10);
  if (!value.includes("T")) return undefined;
  return normalizeSearchTimestamp(value + "Z")?.slice(0, 10);
}

function braveFreshness(options: SearchOptions): string | undefined {
  if (!options.from && !options.to) return undefined;
  const start = options.from ?? "1970-01-01";
  const end = options.to ?? new Date().toISOString().slice(0, 10);
  if (start > end)
    throw new WebPluginError(
      "web_search_option_unsupported",
      "The requested date range is inverted with the default bounds. Supply both from and to.",
    );
  return start + "to" + end;
}

function parseBraveHits(
  body: Uint8Array,
  query: string,
  options: SearchOptions,
): readonly SearchHit[] {
  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: false }).decode(body),
    );
  } catch {
    throw new WebPluginError(
      "web_search_response_invalid",
      "Brave Search returned invalid JSON.",
    );
  }
  const web =
    payload && typeof payload === "object" && "web" in payload
      ? (payload as { web?: unknown }).web
      : undefined;
  const rawResults =
    web && typeof web === "object" && "results" in web
      ? (web as { results?: unknown }).results
      : undefined;
  if (rawResults !== undefined && !Array.isArray(rawResults)) {
    throw new WebPluginError(
      "web_search_response_invalid",
      "Brave Search returned an invalid result collection.",
    );
  }
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of (rawResults ?? []).entries()) {
    if (!raw || typeof raw !== "object") continue;
    const result = raw as BraveWebResult;
    const title = stringValue(result.title, WEB_LIMITS.upstreamTitleChars);
    const rawUrl = typeof result.url === "string" ? result.url.trim() : "";
    // Never shorten or repair a URL. A clipped path can resolve to another document.
    if (rawUrl.length > WEB_LIMITS.searchResultUrlChars) continue;
    if (!title || !rawUrl) continue;
    let parsed: URL;
    try {
      parsed = parsePublicHttpUrl(rawUrl);
    } catch {
      continue;
    }
    const url = parsed.toString();
    if (url.length > WEB_LIMITS.searchResultUrlChars || seen.has(url)) continue;
    if (!matchesSearchDomain(url, options)) continue;
    const providerDate = providerDateLabel(result.page_age);
    if (!matchesSearchDate(providerDate, options)) continue;
    seen.add(url);
    hits.push(
      Object.freeze({
        query,
        title,
        url,
        domain: parsed.hostname.toLowerCase().replace(/^www\./u, ""),
        snippet: stringValue(
          result.description ?? result.snippet,
          WEB_LIMITS.upstreamSnippetChars,
        ),
        rank: index + 1,
        ...(providerDate ? { providerDate } : {}),
      }),
    );
    if (hits.length >= WEB_LIMITS.searchResultsPerQuery) break;
  }
  return Object.freeze(hits);
}

function mapBraveStatus(status: number): WebPluginError {
  if (status === 401 || status === 403) {
    return new WebPluginError(
      "web_search_authentication_failed",
      "Brave Search rejected the configured API key.",
    );
  }
  if (status === 429) {
    return new WebPluginError(
      "web_search_rate_limited",
      "Brave Search rate-limited the request.",
    );
  }
  return new WebPluginError(
    "web_search_upstream_failed",
    `Brave Search returned HTTP ${status}.`,
  );
}

function isTerminalTransportError(code: WebPluginErrorCode): boolean {
  return code === "web_request_aborted" || code === "web_request_timed_out";
}

function delay(ms: number, abortSignal: AbortSignal): Promise<void> {
  if (abortSignal.aborted) {
    return Promise.reject(
      new WebPluginError("web_request_aborted", "The web request was aborted."),
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (operation: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      abortSignal.removeEventListener("abort", onAbort);
      operation();
    };
    const timeout = setTimeout(() => finish(resolve), ms);
    timeout.unref?.();
    const onAbort = () =>
      finish(() =>
        reject(
          new WebPluginError(
            "web_request_aborted",
            "The web request was aborted.",
          ),
        ),
      );
    abortSignal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createBraveClient(params: {
  apiKey: string;
  retryBaseMs: number;
  httpClient: PublicHttpClient;
}): BraveClient {
  const apiKey = params.apiKey.trim();
  return Object.freeze({
    async searchOne(query, queryIndex, abortSignal, options = {}) {
      if (!apiKey) {
        throw new WebPluginError(
          "web_search_api_key_missing",
          "web_search requires BRAVE_SEARCH_API_KEY. Configure the environment variable and restart the runtime.",
        );
      }
      const freshness = braveFreshness(options);
      let lastError: WebPluginError | undefined;
      for (let attempt = 0; attempt <= WEB_LIMITS.retryAttempts; attempt += 1) {
        try {
          const url = new URL(BRAVE_ENDPOINT);
          const scope = options.includeDomains
            ?.map((domain) => "site:" + domain)
            .join(" OR ");
          const scoped = scope ? query + " (" + scope + ")" : query;
          // The local result filter always enforces the scope, even when the hint cannot fit.
          url.searchParams.set("q", scoped.length <= 600 ? scoped : query);
          url.searchParams.set(
            "count",
            String(WEB_LIMITS.searchResultsPerQuery),
          );
          url.searchParams.set("text_decorations", "false");
          url.searchParams.set("result_filter", "web");
          url.searchParams.set("extra_snippets", "false");
          if (options.language)
            url.searchParams.set("search_lang", options.language);
          if (options.country) url.searchParams.set("country", options.country);
          if (options.page)
            url.searchParams.set("offset", String(options.page));
          if (freshness) url.searchParams.set("freshness", freshness);
          url.searchParams.set("safesearch", "moderate");
          const response = await params.httpClient.get({
            url: url.toString(),
            headers: Object.freeze({
              Accept: "application/json",
              "X-Subscription-Token": apiKey,
            }),
            maxBytes: WEB_LIMITS.responseBytes,
            maxRedirects: 0,
            timeoutMs: WEB_LIMITS.requestTimeoutMs,
            abortSignal,
          });
          if (response.status < 200 || response.status >= 300) {
            throw mapBraveStatus(response.status);
          }
          assertJsonResponse(response);
          return Object.freeze({
            query,
            hits: parseBraveHits(response.body, query, options),
          });
        } catch (error) {
          lastError = isWebPluginError(error)
            ? error
            : new WebPluginError(
                "web_search_upstream_failed",
                "Brave Search could not complete the request.",
              );
          if (isTerminalTransportError(lastError.code)) throw lastError;
          if (
            lastError.code !== "web_search_rate_limited" ||
            attempt >= WEB_LIMITS.retryAttempts
          ) {
            break;
          }
          await delay(
            params.retryBaseMs * (attempt + 1) + queryIndex * 100,
            abortSignal,
          );
        }
      }
      return Object.freeze({
        query,
        hits: Object.freeze([]),
        errorCode: lastError?.code ?? "web_search_upstream_failed",
        error:
          lastError?.message ?? "Brave Search could not complete the request.",
      });
    },
  });
}
