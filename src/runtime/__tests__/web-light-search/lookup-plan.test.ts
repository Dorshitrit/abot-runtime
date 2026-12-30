import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { planLookup } from "../../../../plugins/web/source/light/lookup-plan.js";
import { createLightSearchService } from "../../../../plugins/web/source/light/search-service.js";
import { fixtureResponse, article } from "./search-fixture.js";

const fast = { fastLookup: true, discoveryOnly: true };
const home = "https://hub.example/";

describe("SUPER lookup scope", () => {
  test("does not connect text that only resembles a URL or personal identifier", () => {
    for (const token of [
      "person@example.org",
      "project.doc",
      "site:127.0.0.1",
      "site:127.1",
      "site:localhost",
      "site:box.local",
      "site:hub.example:8443",
      "site:user@hub.example",
      "https://user@hub.example/",
      "https://hub.example/a?token=sensitive",
      "https://hub.example/#fragment",
      "https://hub.example:8080/",
      "http://hub.example/",
    ]) {
      expect(planLookup([token], fast)?.starts, token).toEqual([]);
    }
    expect(planLookup(["site:hub.example guide"], {})).toBeUndefined();
    expect(
      planLookup(["site:hub.example guide"], { ...fast, startUrls: [home] }),
    ).toBeUndefined();
  });

  test("combines domain filters without widening or sending search terms", () => {
    const query = "site:hub.example -site:cdn.hub.example shared reference";
    const make = (domains: string[]) =>
      planLookup([query], { ...fast, includeDomains: domains })!;
    expect(make(["other.example"]).starts).toEqual([]);
    expect(make(["sub.hub.example"]).starts).toEqual([
      "https://sub.hub.example/",
    ]);
    expect(make(["hub.example"]).starts).toEqual([home]);
    expect(make(["cdn.hub.example"]).starts).toEqual([]);
    expect(make(["hub.example"]).topics).toEqual(["shared reference"]);
    expect(
      planLookup(["site:hub.example data"], {
        ...fast,
        excludeDomains: ["hub.example"],
      })?.starts,
    ).toEqual([]);
  });

  test("a multi-query search cannot mix site results between queries", async () => {
    const queries = [
      "site:hub.example telescope",
      "site:lab.example telescope",
    ];
    const { search } = createLightSearchService({
      httpClient: {
        async get({ url }) {
          return fixtureResponse(
            url,
            url.endsWith("robots.txt")
              ? "User-agent: *\nAllow: /"
              : article("telescope", "telescope observations"),
          );
        },
      },
    });
    const response = await search(queries, undefined, fast);
    expect(
      response.results.map((result) => result.hits.map((hit) => hit.url)),
    ).toEqual([[home], ["https://lab.example/"]]);
    expect(response.lightSearch?.requests).toBe(4);
  });

  test("never exceeds the source or request budget and never leaks dynamic origins to the catalog", async () => {
    const calls: string[] = [];
    const { search } = createLightSearchService({
      config: { maxRequests: 2, sourceLimit: 1 },
      httpClient: {
        async get({ url }) {
          calls.push(url);
          return fixtureResponse(
            url,
            url.endsWith("robots.txt")
              ? "User-agent: *\nAllow: /"
              : article("lemur research", "lemur measurements"),
          );
        },
      },
    });
    const result = await search(["lemur research"], undefined, {
      ...fast,
      includeDomains: ["hub.example", "lab.example"],
    });
    expect(result.lightSearch?.lookupStarts).toEqual([home]);
    expect(calls).toEqual([home + "robots.txt", home]);
    const control = await search(["lemur research"], undefined, {
      ...fast,
      includeDomains: ["lab.example"],
      excludeDomains: ["lab.example"],
    });
    expect(control.hits).toHaveLength(0);
    expect(calls).toHaveLength(2);
  });
});

describe("catalog enrichment without an explicit host", () => {
  test("ranks only followable visible links, never opening the destination on its own", async () => {
    const other = "https://" + randomUUID() + ".example/directory";
    const calls: string[] = [];
    const { search } = createLightSearchService({
      config: { sourceLimit: 1, maxRequests: 3 },
      httpClient: {
        async get({ url }) {
          calls.push(url);
          return fixtureResponse(
            url,
            url.endsWith("robots.txt")
              ? "User-agent: *\nAllow: /"
              : article(
                  "News",
                  '<a href="' +
                    other +
                    '">lemur conservation</a><a href="https://hidden.example/" hidden>lemur conservation</a><a href="https://ad.example/" rel="sponsored">lemur conservation</a>',
                ),
          );
        },
      },
    });
    const result = await search(["lemur conservation"], undefined, fast);
    expect(result.lightSearch?.scope).toBe("configured_sources");
    expect(result.lightSearch?.unopenedLinks?.map((x) => x.url)).toEqual([
      other,
    ]);
    expect(calls.every((url) => !url.includes(".example"))).toBe(true);
    expect(result.webSources.sources.some((s) => s.url === other)).toBe(false);
    expect(
      (await search(["lemur conservation"], undefined, {})).lightSearch
        ?.unopenedLinks,
    ).toBeUndefined();
  });
  test("filters weak matches before presentation and honors X-Robots-Tag on links", async () => {
    const { search } = createLightSearchService({
      config: { sourceLimit: 1, maxRequests: 3 },
      httpClient: {
        async get({ url }) {
          return fixtureResponse(
            url,
            url.endsWith("robots.txt")
              ? "User-agent: *\nAllow: /"
              : article(
                  "Download",
                  '<a href="https://outside.example/docs">download</a>',
                ),
            { headers: { "x-robots-tag": "nofollow" } },
          );
        },
      },
    });
    const topic = ["download a lemur conservation report"];
    const result = await search(topic, undefined, fast);
    expect(result.lightSearch?.unopenedLinks).toEqual([]);
    expect(result.hits).toEqual([]);
    expect((await search(topic, undefined, {})).hits).toEqual([]);
    expect(
      (await search(["download"], undefined, fast)).lightSearch?.unopenedLinks,
    ).toEqual([]);
  });
});
