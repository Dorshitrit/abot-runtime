import { describe, expect, test } from "vitest";

import { createLightSearchService } from "../../../../plugins/web/source/light/search-service.js";
import { WEB_LIMITS } from "../../../../plugins/web/source/limits.js";
import {
  article,
  feed,
  fixtureHttp,
  fixtureResponse,
  fixtureSource,
} from "./search-fixture.js";

describe("Light search scope and result options", () => {
  test("limits live discovery and cached results while allowing a separate feed origin", async () => {
    const feedSource = fixtureSource("feeds", "report");
    const eligible = {
      ...feedSource,
      allowedOrigins: [
        ...feedSource.allowedOrigins,
        "https://news.publisher.example",
      ],
    };
    const other = fixtureSource("other", "report");
    const target = "https://news.publisher.example/daily";
    const fixture = fixtureHttp(({ url }) => {
      if (url === feedSource.entryUrls[0])
        return fixtureResponse(url, feed([{ title: "Report", url: target }]), {
          contentType: "application/rss+xml",
        });
      return fixtureResponse(url, article("Report", "Public report."));
    });
    const service = createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [other, eligible] },
    });
    const filtered = await service.search(["report"], undefined, {
      includeDomains: ["publisher.example"],
    });
    expect(filtered.hits.map(({ url }) => url)).toEqual([target]);
    expect(filtered.lightSearch?.selectedSources).toEqual([eligible.id]);
    expect(
      fixture.requests.some(({ url }) => url.includes("other.example")),
    ).toBe(false);
    const excluded = await service.search(["report"], undefined, {
      excludeDomains: ["publisher.example"],
    });
    expect(excluded.hits.map(({ url }) => url)).toEqual([other.entryUrls[0]]);
    const count = fixture.requests.length;
    const empty = await service.search(["report"], undefined, {
      includeDomains: ["missing.example"],
    });
    expect(empty.hits).toEqual([]);
    expect(empty.lightSearch?.selectedSources).toEqual([]);
    expect(fixture.requests).toHaveLength(count);
  });

  test("uses inclusive origin dates, never the feed hint or retrieval timestamp", async () => {
    const source = fixtureSource("journal", "report");
    const entries = [
      ["a", "datePublished", "2026-01-01T08:00:00Z"],
      ["b", "dateModified", "2026-01-02T23:59:59Z"],
      ["c", "datePublished", "2025-12-31T23:59:59Z"],
      ["d", "datePublished", "2026-01-03T00:00:00Z"],
      ["e", "", ""],
    ];
    const fixture = fixtureHttp(({ url }) => {
      if (url === source.entryUrls[0]) {
        const links = feed(
          entries.map(([id]) => ({
            title: "Report",
            url: "https://journal.example/" + id,
          })),
        );
        return fixtureResponse(
          url,
          links.replaceAll("</item>", "<pubDate>2026-01-01</pubDate></item>"),
          { contentType: "application/rss+xml" },
        );
      }
      const [, name, value] = entries.find(([id]) => url.endsWith("/" + id))!;
      return fixtureResponse(
        url,
        '<meta itemprop="' +
          name +
          '" content="' +
          value +
          '">' +
          article("Report", "Report evidence."),
      );
    });
    const service = createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [source] },
    });
    const result = await service.search(["report"], undefined, {
      from: "2026-01-01",
      to: "2026-01-02",
    });
    expect(result.hits.map(({ url }) => url)).toEqual([
      "https://journal.example/b",
      "https://journal.example/a",
    ]);
    expect(result.hits[0]?.publishedAt).toBeUndefined();
    expect(result.hits[1]?.publishedAt).toBe("2026-01-01T08:00:00.000Z");
    expect(result.hits[1]?.fetchedAt).toBe(
      result.lightSearch?.sources[1]?.fetchedAt,
    );
    expect((await service.search(["report"])).hits).toHaveLength(5);
  });

  test("rejects unsupported country selection before any origin work", async () => {
    const fixture = fixtureHttp(() => {
      throw new Error("Unexpected request");
    });
    const service = createLightSearchService({
      httpClient: fixture.httpClient,
    });
    await expect(
      service.search(["report"], undefined, { country: "IL" }),
    ).rejects.toMatchObject({
      code: "web_search_option_unsupported",
    });
    expect(fixture.requests).toEqual([]);
  });

  test("prioritizes matching feed dates without using the hint as page evidence", async () => {
    const source = fixtureSource("journal", "report");
    const fixture = fixtureHttp(({ url }) => {
      if (url === source.entryUrls[0]) {
        return fixtureResponse(
          url,
          [
            "<rss><channel>",
            "<item><title>Report</title><link>/old</link><pubDate>2025-01-01</pubDate></item>",
            "<item><title>Report</title><link>/new</link><pubDate>2026-01-01</pubDate></item>",
            "</channel></rss>",
          ].join(""),
          { contentType: "application/rss+xml" },
        );
      }
      return fixtureResponse(url, article("Report", "Undated report."));
    });
    const result = await createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [source], maxRequests: 3 },
    }).search(["report"], undefined, { from: "2026-01-01" });
    expect(fixture.requests.map(({ url }) => url)).toEqual([
      "https://journal.example/robots.txt",
      source.entryUrls[0],
      "https://journal.example/new",
    ]);
    expect(result.hits).toEqual([]);
    expect(result.lightSearch?.stopReason).toBe("request_budget");
  });

  test("paginates each query separately, allocates page bodies fairly and retains discovery receipts", async () => {
    const queries = ["alpha", "beta", "gamma"];
    const source = { ...fixtureSource("journal", "alpha"), keywords: queries };
    const entries = queries.flatMap((query) =>
      Array.from({ length: 6 }, (_, i) => ({
        title: query,
        url: "https://journal.example/" + query + "-" + i,
      })),
    );
    const fixture = fixtureHttp(({ url }) => {
      if (url === source.entryUrls[0])
        return fixtureResponse(url, feed(entries), {
          contentType: "application/rss+xml",
        });
      const title = entries.find((item) => item.url === url)!.title;
      return fixtureResponse(url, article(title, title + " evidence."));
    });
    const service = createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [source] },
    });
    const first = await service.search(queries);
    expect(first.sourceFetches).toHaveLength(WEB_LIMITS.searchSourceFetches);
    expect(first.coverage.readableSources).toBe(first.hits.length);
    expect(first.sourceFetches.map(({ hit }) => hit.query)).toEqual([
      ...queries,
      ...queries,
    ]);
    const next = await service.search(queries, undefined, {
      page: 1,
      discoveryOnly: true,
    });
    expect(next.hits.map(({ rank }) => rank)).toEqual([6, 6, 6]);
    expect(
      next.hits.some(({ url }) => first.hits.some((hit) => hit.url === url)),
    ).toBe(false);
    expect(next.sourceFetches).toEqual([]);
    expect(next.coverage).toMatchObject({
      readableSources: 3,
      coverageStatus: "weak",
    });
    expect(next.coverage.readableChars).toBeGreaterThan(0);
    expect(next.content).toContain("readable_sources: 3 page_bodies_shown: 0");
    expect(next.webSources.sources).toHaveLength(3);
    expect(
      next.webSources.sources.every(
        (s) => s.retrieval === "retrieved" && s.presentation === "snippet",
      ),
    ).toBe(true);
    expect(next.content).not.toContain("content_json:");
  });
});
