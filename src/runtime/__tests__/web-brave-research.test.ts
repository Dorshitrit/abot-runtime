import { describe, expect, test } from "vitest";

import { createWebFetchService } from "../../../plugins/web/source/fetch-service.js";
import { createBraveSearchService } from "../../../plugins/web/source/search-service.js";
import type { SearchOptions } from "../../../plugins/web/source/search-types.js";
import {
  article,
  fixtureHttp,
  fixtureResponse,
} from "./web-light-search/search-fixture.js";

function provider(
  dates: readonly (string | undefined)[],
  destination?: string,
) {
  const hits = dates.map((page_age, index) => ({
    title: "Article " + index,
    url: "https://journal.example/article-" + index,
    description: "Provider snippet " + index,
    page_age,
  }));
  const fixture = fixtureHttp(({ url }) => {
    if (new URL(url).hostname === "api.search.brave.com") {
      return fixtureResponse(url, JSON.stringify({ web: { results: hits } }), {
        contentType: "application/json",
      });
    }
    return {
      ...fixtureResponse(url, article("Article", "Redirected article body")),
      finalUrl: destination ?? url,
    };
  });
  const service = createBraveSearchService({
    apiKey: "fixture",
    retryBaseMs: 0,
    httpClient: fixture.httpClient,
    fetchService: createWebFetchService(fixture.httpClient),
  });
  return {
    hits,
    requests: fixture.requests,
    search: (options: SearchOptions) =>
      service.search(["article"], undefined, options),
  };
}

describe("Brave locale filters", () => {
  test.each([
    ["US", "xx", "US", null, 1],
    ["ZZ", "en-us", "ALL", null, 2],
    ["GR", "el", "GR", "el", 0],
    ["ALL", "zh-hant", "ALL", "zh-hant", 0],
    ["JP", "ja", "JP", "ja", 0],
    ["JP", "jp", "JP", "jp", 0],
    [undefined, undefined, null, null, 0],
  ] as const)(
    "resolves %s and %s on the first request",
    async (country, language, expectedCountry, expectedLanguage, count) => {
      const { search, requests } = provider([]);
      const result = await search(Object.freeze({ country, language }));
      expect(requests).toHaveLength(1);
      const params = new URL(requests[0]!.url).searchParams;
      expect(params.get("country")).toBe(expectedCountry);
      expect(params.get("search_lang")).toBe(expectedLanguage);
      expect(result.filterNotices ?? []).toHaveLength(count);
      if (language && !expectedLanguage) {
        expect(result.content).toContain("language " + language);
        expect(result.content).toContain("omitted");
      }
      if (!count) expect(result.content).not.toContain("unsupported");
    },
  );
});

describe("Brave date evidence", () => {
  test("filters provider dates locally by inclusive UTC days and keeps their provenance", async () => {
    const { search, hits, requests } = provider([
      "2026-04-01T01:00:00+02:00",
      "2026-04-01T02:00:00+02:00",
      "2026-04-30T23:59:59.999Z",
      "2026-04-30T22:30:00-02:00",
      undefined,
    ]);
    const result = await search({
      from: "2026-04-01",
      to: "2026-04-30",
      discoveryOnly: true,
    });
    expect(result.hits.map(({ url }) => url)).toEqual([
      hits[1]!.url,
      hits[2]!.url,
    ]);
    expect(result.content).toContain("provider_date_json:");
    expect(result.content).not.toContain("published_at_json:");
    expect(result.hits.every((hit) => !hit.publishedAt)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).searchParams.get("freshness")).toBe(
      "2026-04-01to2026-04-30",
    );
  });

  test("does not allow unknown or invalid dates to satisfy a range; they remain discoverable without a filter", async () => {
    const { search, hits } = provider([
      undefined,
      "2026-02-30",
      "2026-03-01",
      "03/01/2026",
      "2026-03-01T12:30:00",
    ]);
    const filtered = await search({
      from: "2026-03-01",
      to: "2026-03-01",
      discoveryOnly: true,
    });
    expect(filtered.hits.map(({ url }) => url)).toEqual([
      hits[2]!.url,
      hits[4]!.url,
    ]);
    const unfiltered = await search({ discoveryOnly: true });
    expect(unfiltered.hits).toHaveLength(5);
    expect(unfiltered.hits[1]).not.toHaveProperty("providerDate");
  });

  test.each([{ from: "9999-12-31" }, { to: "1969-12-31" }])(
    "does not send inverted implicit date ranges for %j",
    async (options) => {
      const { search, requests } = provider([]);
      await expect(search(options)).rejects.toMatchObject({
        code: "web_search_option_unsupported",
      });
      expect(requests).toEqual([]);
    },
  );
});

describe("Domain scope after automatic source retrieval", () => {
  test.each([
    { includeDomains: ["journal.example"] },
    { excludeDomains: ["other.example"] },
  ])("omits out-of-scope redirected page evidence with %j", async (options) => {
    const { search, hits } = provider(
      [undefined],
      "https://outside.other.example/landing",
    );
    const result = await search(options);
    expect(result.sourceFetches).toMatchObject([
      { hit: { url: hits[0]!.url }, errorCode: "web_search_source_blocked" },
    ]);
    expect(result.coverage).toMatchObject({
      readableSources: 0,
      failedSourceFetches: 1,
    });
    expect(result.content).not.toContain("Redirected article body");
    expect(result.content).toContain("Provider snippet 0");
    expect(result.webSources.sources).toMatchObject([
      { url: hits[0]!.url, retrieval: "failed", presentation: "snippet" },
    ]);
    expect(JSON.stringify(result)).not.toContain("outside.other.example");
  });

  test("retains in-scope redirects to subdomains", async () => {
    const destination = "https://europe.journal.example/report";
    const { search } = provider([undefined], destination);
    const result = await search({ includeDomains: ["journal.example"] });
    expect(result.coverage.readableSources).toBe(1);
    expect(result.content).toContain("Redirected article body");
    expect(result.webSources.sources[0]?.url).toBe(destination);
  });
});
