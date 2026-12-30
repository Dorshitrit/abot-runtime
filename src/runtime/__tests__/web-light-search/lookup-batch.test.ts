import { describe, expect, test } from "vitest";

import { createLightSearchService } from "../../../../plugins/web/source/light/search-service.js";
import { article, fixtureHttp, fixtureResponse } from "./search-fixture.js";

const fast = { fastLookup: true, discoveryOnly: true };
const first = "https://hub.example/first";
const sameHost = "https://hub.example/second";
const otherHost = "https://lab.example/second";
const topic = "telescope calibration";

function directory(allowed: string, excluded: string) {
  return article(
    topic,
    `<a href="https://${excluded}.example/blocked">${topic}</a>
     <a href="https://${allowed}.example/report">${topic}</a>`,
  );
}

describe("Light automatic lookup attribution", () => {
  test.each([
    { excludeDomains: [], allowed: true },
    { excludeDomains: ["nasa.gov"], allowed: false },
  ])(
    "keeps catalog exclusions local to each cold query with global exclusions $excludeDomains",
    async ({ excludeDomains, allowed }) => {
      function isNasa(url: string) {
        const host = new URL(url).hostname;
        return host === "nasa.gov" || host.endsWith(".nasa.gov");
      }
      const { httpClient, requests } = fixtureHttp(({ url }) =>
        fixtureResponse(
          url,
          article(isNasa(url) ? "NASA astronomy" : "astronomy"),
        ),
      );
      const service = createLightSearchService({ httpClient });
      const result = await service.search(
        ["astronomy -site:nasa.gov", "nasa astronomy"],
        undefined,
        { ...fast, excludeDomains },
      );
      expect(
        result.results.map(({ hits }) => hits.some(({ url }) => isNasa(url))),
      ).toEqual([false, allowed]);
      expect(requests.some(({ url }) => isNasa(url))).toBe(allowed);
    },
  );

  test.each([
    { reverse: false, sourceLimit: 2 },
    { reverse: true, sourceLimit: 2 },
    { reverse: false, sourceLimit: 1 },
  ])(
    "credits only retrieved starts when redirects converge (reverse=$reverse, limit=$sourceLimit)",
    async ({ reverse, sourceLimit }) => {
      const alias = "https://hub.example/alias";
      const final = "https://hub.example/final";
      const red = "https://red.example/report";
      const blue = "https://blue.example/report";
      const queries = [
        `${alias} -site:blue.example ${topic}`,
        `${final} -site:red.example ${topic}`,
      ];
      if (reverse) queries.reverse();
      const { httpClient } = fixtureHttp(({ url }) => {
        if (url === alias)
          return fixtureResponse(url, "", {
            status: 301,
            headers: { location: "/final" },
          });
        if (url === final)
          return fixtureResponse(
            url,
            article(
              topic,
              `<a href="${red}">${topic}</a><a href="${blue}">${topic}</a>`,
            ),
          );
        throw new Error("Unexpected lookup target");
      });
      const service = createLightSearchService({
        httpClient,
        config: { sourceLimit },
      });
      const result = await service.search(queries, undefined, fast);
      // Reaching /final through /alias does not credit a skipped direct start.
      expect
        .soft(result.results.map(({ hits }) => hits.map(({ url }) => url)))
        .toEqual([[final], sourceLimit === 2 ? [final] : []]);
      expect(
        result.lightSearch?.unopenedLinks?.map(({ url }) => url).sort(),
      ).toEqual(sourceLimit === 2 ? [blue, red] : [red]);
      expect(result.webSources.sources).toMatchObject([
        { url: final, retrieval: "retrieved" },
      ]);
    },
  );

  test("reports skipped plain queries in an explicitly scoped batch", async () => {
    const { httpClient, requests } = fixtureHttp(({ url }) =>
      fixtureResponse(url, article(topic)),
    );
    const service = createLightSearchService({ httpClient });
    const result = await service.search(
      [topic, first + " " + topic],
      undefined,
      fast,
    );
    expect(
      result.results.map((item) => item.hits.map((hit) => hit.url)),
    ).toEqual([[], [first]]);
    expect(result.lightSearch?.skippedCatalogQueries).toBe(1);
    expect(result.content).toContain("skippedCatalogQueries");
    expect(requests.map((req) => req.url)).toEqual([
      "https://hub.example/robots.txt",
      first,
    ]);
  });

  test("shares the three starts before admitting extra pages from the same query", async () => {
    const { httpClient } = fixtureHttp(({ url }) =>
      fixtureResponse(url, article(topic)),
    );
    const result = await createLightSearchService({ httpClient }).search(
      [
        first + " " + sameHost + " " + topic,
        otherHost + " " + topic,
        "https://third.example/ " + topic,
      ],
      undefined,
      fast,
    );
    expect(result.lightSearch?.lookupStarts).toEqual([
      first,
      otherHost,
      "https://third.example/",
    ]);
    expect(result.lightSearch?.candidatesOmitted).toBe(1);
  });

  test.each([otherHost, sameHost])(
    "isolates identical topics by exact starting page when the second URL is %s",
    async (second) => {
      const queries = [
        `${first} -site:blue.example ${topic}`,
        `${second} -site:red.example ${topic}`,
      ];
      const { httpClient, requests } = fixtureHttp(({ url }) => {
        if (url === first)
          return fixtureResponse(url, directory("red", "blue"));
        if (url === second)
          return fixtureResponse(url, directory("blue", "red"));
        throw new Error("Unexpected lookup target");
      });
      const service = createLightSearchService({ httpClient });
      const result = await service.search(queries, undefined, fast);
      expect.soft(result.results).toMatchObject([
        { query: queries[0], hits: [{ url: first }] },
        { query: queries[1], hits: [{ url: second }] },
      ]);
      // A blocked link on either page would qualify under the other query.
      const leads = result.lightSearch?.unopenedLinks;
      expect.soft(leads).toHaveLength(2);
      expect(leads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            linkedFrom: first,
            url: "https://red.example/report",
          }),
          expect.objectContaining({
            linkedFrom: second,
            url: "https://blue.example/report",
          }),
        ]),
      );
      expect(result.webSources.sources.map(({ url }) => url).sort()).toEqual(
        [first, second].sort(),
      );
      expect(
        requests
          .map(({ url }) => url)
          .filter((url) => !url.endsWith("/robots.txt"))
          .sort(),
      ).toEqual([first, second].sort());
    },
  );

  test("a bare URL retains the final hit and original receipt after a same-origin redirect", async () => {
    const final = first + "/";
    const { httpClient, requests } = fixtureHttp(({ url }) => {
      if (url === first)
        return fixtureResponse(url, "", {
          status: 301,
          headers: { location: "/first/" },
        });
      if (url === final) return fixtureResponse(url, article(topic));
      throw new Error("Unexpected redirect target");
    });
    const service = createLightSearchService({ httpClient });
    const result = await service.search([first], undefined, fast);
    expect(requests.map(({ url }) => url)).toEqual([
      "https://hub.example/robots.txt",
      first,
      final,
    ]);
    expect(result.results).toMatchObject([
      { query: first, hits: [{ url: final, title: topic }] },
    ]);
    expect(result.lightSearch).toMatchObject({
      fastLookup: true,
      lookupStarts: [first],
      sources: [{ url: final }],
    });
    expect(result.webSources.sources).toMatchObject([
      { requestedUrl: first, url: final, retrieval: "retrieved" },
    ]);
  });
});
