import { describe, expect, test } from "vitest";

import { createLightSearchService } from "../../../../plugins/web/source/light/search-service.js";
import {
  article,
  fixtureHttp,
  fixtureResponse,
  fixtureSource,
} from "./search-fixture.js";

function catalog(...pages: string[]) {
  const urls = pages.map((_, index) => "https://survey.example/" + index);
  const http = fixtureHttp(({ url }) =>
    fixtureResponse(url, pages[urls.indexOf(url)]!),
  );
  const source = { ...fixtureSource("survey", "research"), entryUrls: urls };
  const service = createLightSearchService({
    httpClient: http.httpClient,
    config: { sources: [source] },
  });
  return { ...service, urls, requests: http.requests };
}

describe("Light catalog relevance", () => {
  test("does not drop valid results across page boundaries when the highest-scoring page has scattered terms", async () => {
    const { search, urls } = catalog(
      article(
        "Harbor",
        "<p>weather</p><p>wind</p><p>research</p><p>bulletin</p>",
      ),
      ...Array.from({ length: 6 }, () =>
        article("Report", "Harbor weather and wind."),
      ),
    );
    const query = ["harbor weather wind research bulletin"];
    const first = await search(query);
    const second = await search(query, undefined, { page: 1 });
    expect(first.hits.map(({ url }) => url)).toEqual(urls.slice(1, 6));
    expect(second.hits).toMatchObject([{ url: urls[6], rank: 6 }]);
  });

  test("keeps partial matches when the caller selects the publisher", async () => {
    const { search, urls } = catalog(article("Download", "Current edition."));
    const result = await search(["download lunar telescope"], undefined, {
      includeDomains: ["survey.example"],
    });
    expect(result.hits.map(({ url }) => url)).toEqual(urls);
  });

  test("rejects a repeated incidental term even when the page was already cached", async () => {
    const { search, requests } = catalog(
      article("Download", "Download the download manager."),
    );
    expect((await search(["download"])).hits).toHaveLength(1);
    const count = requests.length;
    const result = await search(["download lunar telescope"]);
    expect(requests).toHaveLength(count);
    expect(result.hits).toEqual([]);
    expect(result.webSources.sources).toEqual([]);
    expect(result.coverage.resultsFound).toBe(0);
  });

  test("requires a single passage to support the title and shows the matching passage", async () => {
    const { search, urls } = catalog(
      article(
        "Harbor",
        "<p>Harbor overview</p><p>Weather and wind advisory for vessels</p>",
      ),
      article(
        "Weather",
        "Harbor " + "unrelated material ".repeat(120) + "wind",
      ),
      article("Directory", "<p>Harbor</p><p>Weather</p><p>Wind</p>"),
    );
    const result = await search(["harbor weather wind research bulletin"]);
    expect(result.hits).toMatchObject([
      { url: urls[0], snippet: expect.stringContaining("wind advisory") },
    ]);
  });

  test("combines the title with new terms in a later passage", async () => {
    const { search } = catalog(
      article(
        "Harbor wind",
        "<p>Harbor wind overview</p><p>Weather forecast for vessels</p>",
      ),
    );
    const result = await search(["harbor wind weather research bulletin"]);
    expect(result.hits[0]?.snippet).toContain("Weather forecast");
  });

  test("preserves partial matches for short queries and counts bilingual terms once", async () => {
    const { search, urls } = catalog(
      article("Space", "Research in orbit."),
      article("Space", "Space attractions."),
    );
    const result = await search(["space", "space atlas", "מחקר בחלל מדע"]);
    expect(result.results.map(({ hits }) => hits.length)).toEqual([2, 2, 1]);
    expect(result.results[2]?.hits[0]?.url).toBe(urls[0]);
  });

  test("retains informative partial matches for publisher and version queries", async () => {
    const { search, urls } = catalog(
      article("NASA update", "The telescope is now in space."),
      article("Node.js v24.6.1", "Security fixes for the current branch."),
      article("News", "Daily headlines."),
    );
    const result = await search([
      "latest NASA space news",
      "latest Node.js releases",
    ]);
    expect(
      result.results.map(({ hits }) => hits.map((hit) => hit.url)),
    ).toEqual([[urls[0]], [urls[1]]]);
  });
});
