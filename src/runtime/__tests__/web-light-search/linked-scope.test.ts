import { describe, expect, test } from "vitest";
import { readLightConfig } from "../../../../plugins/web/source/light/config.js";
import { createLightTransport } from "../../../../plugins/web/source/light/crawl/transport.js";
import { createLinkedSearch } from "../../../../plugins/web/source/light/linked-search.js";
import { createLightSearchService } from "../../../../plugins/web/source/light/search-service.js";
import { article, fixtureHttp, fixtureResponse } from "./search-fixture.js";

const start = "https://guide.example/report";
const robots = "https://guide.example/robots.txt";
const elsewhere = "https://elsewhere.example/article";
const options = { startUrls: [start] };

describe("linked search scopes", () => {
  test.each([
    [{}, 4],
    [{ maxDepth: 0 }, 0],
    [{ maxCandidates: 2 }, 1],
  ] as const)(
    "bounds discovery without visiting link targets (%j)",
    async (config, count) => {
      const urls = Array.from({ length: 6 }, (_, index) =>
        `https://site-${index}.example/`.padEnd(1024, "x"),
      );
      const links = urls
        .map((href) => `<a href="${href}">orbit survey</a>`)
        .join("");
      const fixture = fixtureHttp(({ url }) =>
        fixtureResponse(url, article("Orbit", links)),
      );
      const result = await createLightSearchService({
        httpClient: fixture.httpClient,
        config,
      }).search(["orbit"], undefined, options);
      expect(result.lightSearch?.unopenedLinks?.map(({ url }) => url)).toEqual(
        urls.slice(0, count),
      );
      expect(result.lightSearch?.stopReason).toBe("candidate_budget");
      expect(fixture.requests.map(({ url }) => url)).toEqual([robots, start]);
      expect(result.content.length).toBeLessThanOrEqual(16000);
      expect(result.webSources.sources.map(({ url }) => url)).toEqual([start]);
    },
  );

  test.each([start, robots])(
    "rejects a change of origin from %s",
    async (redirect) => {
      const visited: string[] = [];
      const service = createLightSearchService({
        httpClient: {
          async get({ url }) {
            visited.push(url);
            if (url === redirect)
              return fixtureResponse(url, "", {
                status: 302,
                headers: { location: elsewhere },
              });
            return fixtureResponse(url, "User-agent: *\nAllow: /");
          },
        },
      });
      await expect(
        service.search(["orbit"], undefined, options),
      ).rejects.toMatchObject({
        code: "web_search_sources_unavailable",
        metadata: {
          scope: "linked_pages",
          sourceErrors: [
            { url: start, errorCode: "web_search_source_blocked" },
          ],
        },
      });
      expect(visited).toEqual(redirect === start ? [robots, start] : [robots]);
    },
  );

  test("requires an exact start and isolates parallel sessions on a shared transport", async () => {
    const config = readLightConfig(undefined);
    const fixture = fixtureHttp(({ url }) =>
      fixtureResponse(url, article("orbit")),
    );
    const transport = createLightTransport({
      httpClient: fixture.httpClient,
      config,
    });
    const a = transport.createSession(
      undefined,
      createLinkedSearch(config, [start]),
    );
    const b = transport.createSession(
      undefined,
      createLinkedSearch(config, [elsewhere]),
    );
    const catalog = transport.createSession();
    try {
      const blocked = { code: "web_search_source_blocked" };
      await expect(a.get(elsewhere)).rejects.toMatchObject(blocked);
      await expect(b.get(start)).rejects.toMatchObject(blocked);
      await expect(a.get(start + "?other")).rejects.toMatchObject(blocked);
      await expect(catalog.get(start)).rejects.toMatchObject(blocked);
      expect(fixture.requests).toHaveLength(0);
      await Promise.all([a.get(start), b.get(elsewhere)]);
      expect(fixture.requests.map((r) => r.url).sort()).toEqual(
        [
          start,
          elsewhere,
          robots,
          "https://elsewhere.example/robots.txt",
        ].sort(),
      );
    } finally {
      a.dispose();
      b.dispose();
      catalog.dispose();
    }
  });

  test("checks redirected paths against robots and never expands a sitemap", async () => {
    const visited: string[] = [];
    const service = createLightSearchService({
      httpClient: {
        async get({ url }) {
          visited.push(url);
          if (url === robots)
            return fixtureResponse(
              url,
              "User-agent: *\nDisallow: /denied\nSitemap: " + elsewhere,
            );
          return fixtureResponse(url, "", {
            status: 301,
            headers: { location: "/denied" },
          });
        },
      },
    });
    await expect(
      service.search(["orbit"], undefined, options),
    ).rejects.toMatchObject({
      metadata: { sourceErrors: [{ errorCode: "web_search_source_blocked" }] },
    });
    expect(visited).toEqual([robots, start]);
  });

  test("counts robots in the existing budget and honors caller cancellation", async () => {
    const fixture = fixtureHttp(({ url }) =>
      fixtureResponse(url, article("orbit")),
    );
    const service = createLightSearchService({
      httpClient: fixture.httpClient,
      config: { maxRequests: 1 },
    });
    const result = await service.search(["orbit"], undefined, options);
    expect(result.lightSearch).toMatchObject({
      scope: "linked_pages",
      requests: 1,
      stopReason: "request_budget",
      sources: [],
    });
    await expect(
      service.search(["orbit"], AbortSignal.abort(), options),
    ).rejects.toMatchObject({ code: "web_request_aborted" });
    expect(fixture.requests.map((r) => r.url)).toEqual([robots]);
  });
});
