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

const page = "https://publisher.example/articles/";
const anchor = '<a href="https://other.example/story">Story</a>';

describe("explicit linked search anchors", () => {
  test("uses visible text, resolves actual URLs, and deduplicates after filtering", () => {
    const response = fixtureResponse(
      page,
      `
      <head><base href="../reports/"><link rel="alternate" href="/feed.xml" type="application/rss+xml"></head>
      <template><a href="/template">Hidden</a></template>
      <div hidden><a href="/private">Hidden</a></div>
      <a style="display: none" href="/invisible">Hidden</a>
      <a href="/empty" title="No visible label"><img alt="Picture"></a>
      <a href="/empty"><span aria-hidden="true">Hidden</span></a>
      <a href="#section">Section</a><a href=" ">Empty</a>
      <a href="javascript:alert(1)">Script</a>
      <a href="http://127.0.0.1/">Local</a>
      <a href="https://user:password@other.example/private">Credentials</a>
      <a href="today#thumbnail"><img src="/picture"></a>
      <a href="today#text" title="Not the label">שלום <i>עולם</i><span hidden>Hidden</span></a>
      <a href="today#duplicate">Duplicate</a>
      ${anchor}`,
    );
    const linked = parseLightDocument(response, 2, true);
    expect(linked.partial).toBe(false);
    expect(linked.links).toEqual([
      {
        kind: "page",
        url: "https://publisher.example/reports/today",
        title: "שלום עולם",
      },
      { kind: "page", url: "https://other.example/story", title: "Story" },
    ]);
    expect(parseLightDocument(response, 1, true)).toMatchObject({
      links: [linked.links[0]],
      partial: true,
    });
    expect(parseLightDocument(response, 2).links[0]?.kind).toBe("feed");
  });

  test.each(["http://127.0.0.1/", "https://other.example/" + "x".repeat(4096)])(
    "never retargets links with a blocked or oversized base (case %#)",
    (base) => {
      const response = fixtureResponse(
        page,
        '<base href="' + base + '"><a href="/report">Report</a>' + anchor,
      );
      expect(
        parseLightDocument(response, 3, true).links.map((link) => link.url),
      ).toEqual(["https://other.example/story"]);
    },
  );

  test("excludes non-editorial relations, alternate and feed links", () => {
    const markup = [
      "tag NOFOLLOW",
      "UGC",
      "sponsored external",
      "alternate",
      "sitemap",
    ]
      .map((rel, i) => '<a rel="' + rel + '" href="/' + i + '">Other</a>')
      .join("");
    const response = fixtureResponse(
      page,
      markup + '<a href="/rss" type="application/rss+xml">Feed</a>' + anchor,
    );
    expect(parseLightDocument(response, 4, true).links).toEqual([
      { kind: "page", url: "https://other.example/story", title: "Story" },
    ]);
  });

  test.each([
    { meta: "noindex, follow", tag: "all", noIndex: true, count: 1 },
    { meta: "none", tag: "follow", noIndex: true, count: 0 },
    { meta: "noFollow", tag: "index", noIndex: false, count: 0 },
    { meta: "index", tag: "NOINDEX,follow", noIndex: true, count: 1 },
    { meta: "all", tag: ["noindex", "NOFOLLOW"], noIndex: true, count: 0 },
    { meta: "all", tag: "*: none", noIndex: true, count: 0 },
    { meta: "index", tag: "otherbot: nofollow", noIndex: false, count: 1 },
  ])(
    "combines meta=$meta with generic X-Robots-Tag=$tag",
    ({ meta, tag, noIndex, count }) => {
      const response = fixtureResponse(
        page,
        '<meta name="robots" content="' + meta + '">' + anchor,
        { headers: { "x-robots-tag": tag } },
      );
      const linked = parseLightDocument(response, 5, true);
      expect(linked.noIndex).toBe(noIndex);
      expect(linked.links).toHaveLength(count);
    },
  );

  test.each([
    [
      "application/rss+xml",
      feed([{ title: "Story", url: "https://other.example/story" }]),
    ],
    [
      "application/atom+xml",
      '<feed><entry><title>Story</title><link href="https://other.example/story"/></entry></feed>',
    ],
    [
      "application/xml",
      "<urlset><url><loc>https://other.example/story</loc></url></urlset>",
    ],
  ])("does not expand %s as a linked page", (contentType, body) => {
    const response = fixtureResponse(page, body, { contentType });
    expect(parseLightDocument(response, 5).links).toHaveLength(1);
    expect(parseLightDocument(response, 5, true).links).toEqual([]);
  });

  test("isolates linked retrieval from cached catalog documents in both directions", async () => {
    const source = fixtureSource("publisher", "science");
    const config = readLightConfig({ sources: [source] });
    const cache = createDocumentCache(config);
    const { httpClient } = fixtureHttp(({ url }) =>
      fixtureResponse(url, anchor, {
        headers: { "x-robots-tag": "none" },
      }),
    );
    const session = createLightTransport({
      config,
      httpClient,
    }).createSession();
    const params = { url: page, config, cache, session, sourceId: source.id };
    try {
      const catalog = await readLightDocument(params);
      expect(catalog.record.document.links).toHaveLength(1);
      const linked = await readLightDocument({ ...params, linkedSearch: true });
      expect(linked.fromCache).toBe(false);
      expect(linked.record.document.links).toEqual([]);
      expect((await readLightDocument(params)).record).toBe(catalog.record);
    } finally {
      session.dispose();
    }
  });
});
