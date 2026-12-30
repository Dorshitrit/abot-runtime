import { describe, expect, test } from "vitest";

import { createLightSearchService } from "../../../../plugins/web/source/light/search-service.js";
import { selectLightSources } from "../../../../plugins/web/source/light/sources/source-selection.js";
import {
  article,
  feed,
  fixtureHttp,
  fixtureResponse,
  fixtureSource,
} from "./search-fixture.js";

describe("Light topic discovery and page evidence", () => {
  test.each(["feed", "page"])(
    "prefers a topical bulletin dated by the %s to a directory heading and shows more than its title",
    async (dateSource) => {
      const source = fixtureSource("harbor", "weather");
      const entry = "https://harbor.example/update";
      const index = "https://harbor.example/list";
      const fixture = fixtureHttp(({ url }) => {
        if (url === source.entryUrls[0])
          return fixtureResponse(
            url,
            "<rss><channel><item><title>Harbor issues wind advisory</title><link>/update</link>" +
              "<pubDate>2026-01-04</pubDate></item></channel></rss>",
            { contentType: "application/rss+xml" },
          );
        if (url === entry)
          return fixtureResponse(
            url,
            (dateSource === "page"
              ? '<meta itemprop="datePublished" content="2026-01-04">'
              : "") +
              "<title>Harbor issues wind advisory</title><main><h1>Harbor issues wind advisory</h1>" +
              "<p>Harbor weather reports predict strong winds.</p><a href='/list'>More</a></main>",
          );
        return fixtureResponse(
          url,
          "<title>Harbor News</title><main><h1>Harbor News</h1><p>Browse sections</p></main>",
        );
      });
      const publisher =
        dateSource === "page" ? { ...source, entryUrls: [entry] } : source;
      const result = await createLightSearchService({
        httpClient: fixture.httpClient,
        config: { sources: [publisher] },
      }).search(["latest harbor weather news"]);
      expect(result.hits.map(({ url }) => url)).toEqual([entry, index]);
      expect(result.hits[0]?.publishedAt).toBe(
        dateSource === "page" ? "2026-01-04T00:00:00.000Z" : undefined,
      );
      expect(result.hits[0]?.snippet).toContain("strong winds");
      expect(result.hits[1]?.snippet).toBe("Browse sections");
    },
  );

  test("keeps the shared request limit out of individual publisher failures", async () => {
    const sources = [
      fixtureSource("north", "orbit"),
      fixtureSource("south", "orbit"),
    ];
    const fixture = fixtureHttp(({ url }) =>
      fixtureResponse(url, article("Orbit", "Orbit report.")),
    );
    const result = await createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources, maxRequests: 3 },
    }).search(["orbit"]);
    expect(result.hits).toHaveLength(1);
    expect(fixture.requests).toHaveLength(3);
    expect(result.lightSearch).toMatchObject({
      requests: 3,
      stopReason: "request_budget",
      sourceErrors: [],
    });
  });

  test("matches a Hebrew catalog subject against an English feed and English article within the crawl budget", async () => {
    const source = fixtureSource("observatory", "space");
    const target = "https://observatory.example/report";
    const fixture = fixtureHttp(({ url }) => {
      if (url === source.entryUrls[0])
        return fixtureResponse(
          url,
          feed([
            {
              title: "Department meeting",
              url: "https://observatory.example/meeting",
            },
            { title: "Space research", url: target },
          ]),
          { contentType: "application/rss+xml" },
        );
      return fixtureResponse(
        url,
        article("Space research", "A space research collaboration."),
      );
    });
    const service = createLightSearchService({
      httpClient: fixture.httpClient,
      config: {
        sources: [fixtureSource("gardens", "flowers"), source],
        sourceLimit: 1,
        maxRequests: 3,
      },
    });
    const result = await service.search(["מחקר בחלל"]);
    expect(result.hits.map(({ url }) => url)).toEqual([target]);
    expect(result.hits[0]?.snippet).toContain("space research");
    expect(fixture.requests.map(({ url }) => url)).toEqual([
      "https://observatory.example/robots.txt",
      source.entryUrls[0],
      target,
    ]);
  });

  test("prefers query language and distinct subjects when the catalog lacks the query", () => {
    const sources = [
      fixtureSource("a", "garden"),
      ...["weather", "weather", "sport"].map((keyword, i) => ({
        ...fixtureSource("local-" + i, keyword),
        languages: ["he"],
      })),
    ];
    const ids = selectLightSources(["רכבת"], sources, 2).map(({ id }) => id);
    expect(ids).toEqual(["local-0", "local-2"]);
    expect(
      selectLightSources(["רכבת"], [...sources].reverse(), 2).map(
        ({ id }) => id,
      ),
    ).toEqual(ids);
    expect(
      selectLightSources(["רכבת"], sources, 1, { language: "en-US" })[0]?.id,
    ).toBe("a");
  });

  test("applies a language preference without discarding other relevant pages", async () => {
    const english = fixtureSource("english", "technology");
    const hebrew = {
      ...fixtureSource("hebrew", "טכנולוגיה"),
      languages: ["he"],
    };
    const fixture = fixtureHttp(({ url }) =>
      fixtureResponse(
        url,
        url === english.entryUrls[0]
          ? article("Technology", "Technology")
          : article("טכנולוגיה", "טכנולוגיה"),
      ),
    );
    const service = createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [english, hebrew] },
    });
    const first = await service.search(["technology"], undefined, {
      language: "he-IL",
    });
    const second = await service.search(["technology"], undefined, {
      language: "en",
    });
    expect(first.hits.map(({ url }) => url)).toEqual([
      hebrew.entryUrls[0],
      english.entryUrls[0],
    ]);
    expect(second.hits.map(({ url }) => url)).toEqual([
      english.entryUrls[0],
      hebrew.entryUrls[0],
    ]);
  });

  test("finds a passage past the first snippet window on an unbroken page", async () => {
    const source = fixtureSource("science", "orbit");
    const fixture = fixtureHttp(({ url }) =>
      fixtureResponse(
        url,
        article(
          "Notes",
          "Long introduction. ".repeat(100) + "The orbit shifted.",
        ),
      ),
    );
    const result = await createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [source] },
    }).search(["orbit"]);
    expect(result.hits[0]?.snippet).toContain("orbit shifted");
  });

  test("uses the HTML charset for both article text and link discovery", async () => {
    const source = fixtureSource("observatory", "space");
    const fixture = fixtureHttp(({ url }) => {
      const response = fixtureResponse(url, "");
      // Windows-1255 bytes for חלל. No HTTP charset is declared.
      const body = Buffer.concat([
        Buffer.from('<meta charset="windows-1255"><main>'),
        Buffer.from([0xe7, 0xec, 0xec]),
        Buffer.from('</main><a href="/record">'),
        Buffer.from([0xe7, 0xec, 0xec]),
        Buffer.from("</a>"),
      ]);
      return { ...response, body, bytesRead: body.length };
    });
    const result = await createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [source] },
    }).search(["space"]);
    expect(result.hits.map(({ snippet }) => snippet)).toEqual(["חלל", "חלל"]);
  });

  test("retains usable articles beside a failed page and counts each failed URL once", async () => {
    const source = fixtureSource("archive", "orbit");
    const failed = {
      title: "Orbit launch",
      url: "https://archive.example/blocked",
    };
    const available = {
      title: "Orbit update",
      url: "https://archive.example/update",
    };
    const fixture = fixtureHttp(({ url }) => {
      if (url === source.entryUrls[0])
        return fixtureResponse(url, feed([failed, failed, available]), {
          contentType: "application/rss+xml",
        });
      if (url === failed.url)
        return fixtureResponse(url, "Forbidden", { status: 403 });
      return fixtureResponse(
        url,
        article(available.title, "Orbit update evidence."),
      );
    });
    const result = await createLightSearchService({
      httpClient: fixture.httpClient,
      config: { sources: [source] },
    }).search(["orbit"]);
    expect(result.hits.map(({ url }) => url)).toEqual([available.url]);
    expect(result.lightSearch?.sourceErrors).toEqual([
      expect.objectContaining({
        url: failed.url,
        errorCode: "web_fetch_http_error",
      }),
    ]);
    expect(result.coverage.readableSources).toBe(1);
  });

  test.each(["empty_feed", "blocked_article", "blank_page"])(
    "distinguishes unavailable evidence from no matching text for %s",
    async (kind) => {
      const source = fixtureSource("archive", "orbit");
      const target = "https://archive.example/observation";
      const fixture = fixtureHttp(({ url }) => {
        if (url === source.entryUrls[0])
          return fixtureResponse(
            url,
            feed(
              kind === "empty_feed" ? [] : [{ title: "Orbit", url: target }],
            ),
            { contentType: "application/rss+xml" },
          );
        if (kind === "blocked_article")
          return fixtureResponse(url, "Forbidden", { status: 403 });
        return fixtureResponse(url, "<html><body>  </body></html>");
      });
      const service = createLightSearchService({
        httpClient: fixture.httpClient,
        config: { sources: [source] },
      });
      await expect(service.search(["orbit"])).rejects.toMatchObject({
        code: "web_search_sources_unavailable",
        metadata: {
          consultedSources: [source.id],
          sources: [],
          ...(kind === "blocked_article"
            ? {
                sourceErrors: [
                  expect.objectContaining({
                    url: target,
                    errorCode: "web_fetch_http_error",
                  }),
                ],
              }
            : {}),
        },
      });
    },
  );
});
