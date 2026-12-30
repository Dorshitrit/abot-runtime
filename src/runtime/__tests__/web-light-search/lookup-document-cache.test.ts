import { describe, expect, test } from "vitest";
import { readLightConfig } from "../../../../plugins/web/source/light/config.js";
import { createLightTransport } from "../../../../plugins/web/source/light/crawl/transport.js";
import { createDocumentCache } from "../../../../plugins/web/source/light/documents/document-cache.js";
import { readLightDocument } from "../../../../plugins/web/source/light/documents/document-reader.js";
import { parseLightDocument } from "../../../../plugins/web/source/light/documents/extract-document.js";
import {
  feed,
  fixtureHttp,
  fixtureResponse,
  fixtureSource,
} from "./search-fixture.js";

const source = fixtureSource("publisher", "science");
const url = "https://publisher.example/index";
const html = '<main><a href="/study">Science</a></main>';

function setup(tag: string, cacheMaxDocuments = 10) {
  const config = readLightConfig({ sources: [source], cacheMaxDocuments });
  const cache = createDocumentCache(config);
  const { httpClient } = fixtureHttp(({ url }) =>
    fixtureResponse(url, html, {
      contentType: "TEXT/HTML; charset=UTF-8",
      headers: { "x-robots-tag": tag },
    }),
  );
  const session = createLightTransport({ config, httpClient }).createSession();
  return { config, cache, session, sourceId: source.id, url };
}

describe("Light lookup extraction and cache isolation", () => {
  test.each(["nofollow", "none"])(
    "honors %s after a legacy uppercase HTML cache hit",
    async (tag) => {
      const params = setup(tag);
      const ids = new Set([source.id]);
      const { cache, session } = params;
      try {
        const legacy = await readLightDocument(params);
        expect(legacy.record.document.links).toHaveLength(1);
        expect(cache.forSources(ids, Date.now(), true)).toEqual([]);
        const fast = await readLightDocument({ ...params, lookup: true });
        expect(fast.fromCache).toBe(false);
        expect(fast.record.document).toMatchObject({
          noIndex: tag === "none",
          links: [],
          lookupLinks: [],
        });
        expect(cache.forSources(ids, Date.now(), true)).toEqual(
          tag === "none" ? [] : [fast.record],
        );
        expect(cache.forSources(ids)).toEqual([legacy.record]);
        expect((await readLightDocument(params)).record).toBe(legacy.record);
        const repeated = await readLightDocument({ ...params, lookup: true });
        expect(repeated.fromCache).toBe(tag !== "none");
      } finally {
        session.dispose();
      }
    },
  );

  test("noindex preserves follow while header and markup restrictions combine", () => {
    const inspect = (meta: string) =>
      parseLightDocument(
        fixtureResponse(
          url,
          '<meta name="robots" content="' + meta + '">' + html,
          {
            headers: { "x-robots-tag": "noindex, follow" },
          },
        ),
        8,
        false,
        true,
      );
    const allowed = inspect("all");
    expect(allowed.noIndex).toBe(true);
    expect(allowed.links).toHaveLength(1);
    expect(allowed.lookupLinks).toHaveLength(1);
    expect(inspect("nofollow")).toMatchObject({
      noIndex: true,
      links: [],
      lookupLinks: [],
    });
  });

  test("honors robots headers on discovery XML and plain text without changing legacy rules", () => {
    const headers = { "x-robots-tag": "none" };
    const rss = fixtureResponse(
      url,
      feed([{ title: "Study", url: url + "/article" }]),
      {
        contentType: "application/rss+xml",
        headers,
      },
    );
    expect(parseLightDocument(rss, 8).links).toHaveLength(1);
    expect(parseLightDocument(rss, 8, false, true)).toMatchObject({
      noIndex: true,
      links: [],
    });
    const text = fixtureResponse(url, "Study", {
      contentType: "text/plain",
      headers,
    });
    expect(parseLightDocument(text, 8, false, true).noIndex).toBe(true);
  });

  test("retains the initial request across redirects and reprojects cache aliases", async () => {
    const params = setup("all");
    const finalUrl = url + "/";
    const session = {
      ...params.session,
      get: async () => fixtureResponse(finalUrl, html),
    };
    const read = (requested: string) =>
      readLightDocument({ ...params, url: requested, session, lookup: true });
    try {
      const first = await read(url);
      expect(first.record.page).toMatchObject({ requestedUrl: url, finalUrl });
      expect(await read(finalUrl)).toMatchObject({
        fromCache: true,
        record: { page: { requestedUrl: finalUrl, finalUrl } },
      });
      expect((await read(url)).record.page?.requestedUrl).toBe(url);
      expect(params.cache.get(url)).toBeUndefined();
      expect(params.cache.get(finalUrl)).toBeUndefined();
    } finally {
      params.session.dispose();
    }
  });

  test("shares the entry budget across modes", async () => {
    const params = setup("all", 1);
    try {
      await readLightDocument(params);
      const fast = await readLightDocument({ ...params, lookup: true });
      expect(params.cache.size()).toBe(1);
      expect(params.cache.get(url)).toBeUndefined();
      expect(params.cache.get(url, Date.now(), true)).toBe(fast.record);
    } finally {
      params.session.dispose();
    }
  });
});
