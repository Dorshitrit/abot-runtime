import { describe, expect, test } from "vitest";

import { createLightSearchService } from "../../../../plugins/web/source/light/search-service.js";
import {
  article,
  feed,
  fixtureHttp,
  fixtureResponse,
} from "./search-fixture.js";

const ea = { siteLookup: true, discoveryOnly: true };
const nasaFeed = "https://www.nasa.gov/feed/";
const nodeFeed = "https://nodejs.org/en/feed/blog.xml";
const mission = "https://www.nasa.gov/news-release/mission";
const telescope = "https://science.nasa.gov/telescope";
const release = "https://nodejs.org/en/blog/release/v26";
const outside = "https://mirror.example/news";
const queries = ["update site:nasa.gov", "site:nodejs.org update"];

function publishers() {
  const http = fixtureHttp(({ url }) => {
    if (url === nasaFeed || url === nodeFeed) {
      const articles = url === nasaFeed ? [mission, telescope] : [release];
      const body = feed(
        [...articles, outside].map((url) => ({ title: "Update", url })),
      );
      return fixtureResponse(url, body, { contentType: "application/rss+xml" });
    }
    if (![mission, telescope, release].includes(url))
      return fixtureResponse(url, article("Archive"));
    const date = url === telescope ? "2026-02-02" : "2026-02-01";
    const published = `<meta property="article:published_time" content="${date}">`;
    return fixtureResponse(
      url,
      published + article("Update", "Publisher announcement."),
    );
  });
  const service = createLightSearchService({ httpClient: http.httpClient });
  return { ...service, urls: () => http.requests.map(({ url }) => url) };
}

describe("Light catalog site filters", () => {
  test("does not turn catalog publishers into external roots in a mixed batch", async () => {
    const { search, urls } = publishers();
    const result = await search(
      ["site:nasa.gov archive", "site:mirror.example archive", "archive"],
      undefined,
      ea,
    );
    expect(result.lightSearch?.skippedCatalogQueries).toBe(2);
    expect(
      result.results.map((query) => query.hits.map((hit) => hit.url)),
    ).toEqual([[], ["https://mirror.example/"], []]);
    expect(urls()).toEqual([
      "https://mirror.example/robots.txt",
      "https://mirror.example/",
    ]);
    const catalog = await search(queries, undefined, ea);
    expect(catalog.hits.map((hit) => hit.url)).toContain(mission);
    expect(urls()).toContain(nasaFeed);
  });

  test("keeps the built-in publisher feeds and isolates identical topics on cold and warm searches", async () => {
    const { search, urls } = publishers();
    const first = await search(queries, undefined, ea);
    expect(urls()).toEqual(
      expect.arrayContaining([nasaFeed, nodeFeed, mission, telescope, release]),
    );
    expect(urls()).not.toContain("https://nasa.gov/");
    expect(urls()).not.toContain("https://nodejs.org/");
    expect(urls()).not.toContain(outside);
    const cold = urls();
    const warm = await search(queries, undefined, ea);
    expect(urls()).toEqual(cold);
    expect(warm.lightSearch?.cache.hits).toBeGreaterThan(0);
    for (const result of [first, warm]) {
      expect(result.lightSearch?.scope).toBe("configured_sources");
      expect(
        result.results.map(({ hits }) => hits.map(({ url }) => url).sort()),
      ).toEqual([[mission, telescope].sort(), [release]]);
    }
  });

  test("keeps positive and negative filters local to each query, including on cached pages", async () => {
    const { search } = publishers();
    await search(queries, undefined, ea);
    const result = await search(
      [
        "site:nasa.gov -site:science.nasa.gov update",
        "update -site:nasa.gov",
        "site:science.nasa.gov update",
      ],
      undefined,
      { ...ea, includeDomains: ["nasa.gov", "nodejs.org"] },
    );
    expect(
      result.results.map(({ hits }) => hits.map(({ url }) => url)),
    ).toEqual([[mission], [release], [telescope]]);
  });

  test("retains an inclusive publication window for a site without keywords", async () => {
    const { search } = publishers();
    const result = await search(["site:nasa.gov"], undefined, {
      ...ea,
      from: "2026-02-02",
      to: "2026-02-02",
    });
    expect(result.hits.map(({ url }) => url)).toEqual([telescope]);
  });

  test("invalid, blocked and unavailable sites cannot fall back to cached results or direct access", async () => {
    const { search, urls } = publishers();
    await search(queries, undefined, ea);
    const cold = urls();
    for (const [query, options] of [
      ["site:127.0.0.1 update", ea],
      ["site:mirror.example:8443 update", ea],
      ["site:mirror.example -site:mirror.example update", ea],
      [
        "site:mirror.example update",
        { ...ea, excludeDomains: ["mirror.example"] },
      ],
      ["site:nasa.gov update", { ...ea, includeDomains: ["nodejs.org"] }],
      ["site:mirror.example update", { discoveryOnly: true }],
    ] as const) {
      const result = await search([query], undefined, options);
      expect(result.hits, query).toEqual([]);
      expect(result.webSources.sources, query).toEqual([]);
      expect(urls(), query).toEqual(cold);
    }
  });
});
