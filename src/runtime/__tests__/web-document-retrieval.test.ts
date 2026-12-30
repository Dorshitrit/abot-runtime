import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { createWebFetchService } from "../../../plugins/web/source/fetch-service.js";
import { WEB_LIMITS } from "../../../plugins/web/source/limits.js";
import type { PublicHttpResponse } from "../../../plugins/web/source/public-http.js";

const url = "https://publisher.example/story/";
function response(
  input: string | Buffer,
  contentType = "text/html",
  options: Partial<PublicHttpResponse> = {},
): PublicHttpResponse {
  const body = Buffer.from(input);
  return {
    requestedUrl: url,
    finalUrl: url,
    status: 200,
    headers: { "content-type": contentType },
    body,
    bytesRead: body.length,
    partialContent: false,
    ...options,
  };
}

function fromResponse(input: PublicHttpResponse) {
  return createWebFetchService({ get: async () => input });
}

describe("public document retrieval", () => {
  test("retains structure and resolves actual links against the fetched source", async () => {
    const finalUrl = "https://archive.example/path/story";
    const get = vi.fn(async () =>
      response(
        `<!doctype html>
      <html><head><title>Policy &amp; Research</title>
      <meta property="article:published_time" content="2026-12-11">
      <meta itemprop="dateModified" content="2026-12-12T05:00:00+02:00">
      <link rel="canonical" href="https://never-fetched.example">
      </head><body><nav>Navigation</nav>
      <main><h1>Findings</h1>
      <p>Research <strong>matters</strong> &amp; dates count.</p>
      <p hidden>hidden</p><template>hidden</template>
      <aside>advertisement</aside><script>document.title = 'fake';</script>
      <table><tr><th>Topic</th><th>Count</th></tr>
      <tr><td>Pages</td><td>42</td></tr></table>
      <p><a href="details?a=1&amp;b=2">More <b>details</b></a></p>
      <a href="details?a=1&amp;b=2">Second reference</a>
      <a href="http://127.0.0.1/">Local</a>
      <a href="javascript:alert(1)">Script</a>
      <a href="https://user:pass@publisher.example">Credentials</a>
      <a href="#section">Section</a>
      </main><footer>Footer</footer></body></html>`,
        "text/html",
        { finalUrl },
      ),
    );
    const page = await createWebFetchService({ get }).fetchDocument(url);
    expect(get).toHaveBeenCalledTimes(1);
    expect(page).toMatchObject({
      requestedUrl: url,
      finalUrl,
      title: "Policy & Research",
      publishedAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-12T03:00:00.000Z",
      links: [
        {
          url: "https://archive.example/path/details?a=1&b=2",
          title: "More details",
        },
      ],
      partialContent: false,
      textTruncated: false,
    });
    expect(new Date(page.fetchedAt).toISOString()).toBe(page.fetchedAt);
    expect(page.text).toContain(
      "Findings\nResearch matters & dates count.\nTopic | Count\nPages | 42",
    );
    expect(page.text).not.toMatch(
      /hidden|advertisement|fake|Navigation|Footer/u,
    );
  });

  test("keeps nested and adjacent articles without projecting a fake script article", async () => {
    const page = await fromResponse(
      response(`
      <script>const hidden = '<article>fake</article>'</script>
      <article data-note="a > b">Intro <article>Nested</article>Tail</article>
      <article>Second article</article>`),
    ).fetchDocument(url);
    expect(page.text).toBe("Intro\nNested\nTail\nSecond article");
  });

  test("uses a later visible headline for an image-only link without reordering or replacing named links", async () => {
    const doc = await fromResponse(
      response(`
      <div hidden><a href="/hidden"><h3>Hidden headline</h3></a></div>
      <main>
        <a href="/story" aria-labelledby="headline"><img src="thumb.jpg"></a>
        <a href="/other">Other</a>
        <a href="/story"><h3 id="headline">Visible <em>headline</em></h3></a>
        <a href="/story">Read more</a>
      </main>`),
    ).fetchDocument(url);
    expect(doc.text).not.toContain("Hidden headline");
    expect(doc.links).toEqual([
      { url: "https://publisher.example/story", title: "Visible headline" },
      { url: "https://publisher.example/other", title: "Other" },
    ]);
  });

  test("upgrades a missing label after the link limit without adding a new target", async () => {
    const others = Array.from(
      { length: 127 },
      (_, i) => '<a href="/item/' + i + '">Item</a>',
    ).join("");
    const doc = await fromResponse(
      response(
        '<a href="/first"><img src="picture.jpg"></a>' +
          others +
          '<a href="/extra">Extra</a><a href="/first">First article</a>',
      ),
    ).fetchDocument(url);
    expect(doc.links).toHaveLength(128);
    expect(doc.links[0]).toEqual({
      url: "https://publisher.example/first",
      title: "First article",
    });
    expect(doc.links.some((link) => link.url.endsWith("/extra"))).toBe(false);
  });

  test("limits outgoing links without truncating the document or inventing long URLs", async () => {
    const links = Array.from(
      { length: 140 },
      (_, i) => `<a href="${i}">Link ${i}</a>`,
    ).join(" ");
    const page = await fromResponse(
      response(
        `<base href="/docs/"><main><a href="/${"א".repeat(900)}">Long</a>${links}</main>`,
      ),
    ).fetchDocument(url);
    expect(page.links).toHaveLength(128);
    expect(page.links[0]).toEqual({
      url: "https://publisher.example/docs/0",
      title: "Link 0",
    });
    expect(page.text).toContain("Link 139");
    expect(page.textTruncated).toBe(false);
  });

  test("prioritizes article links over menus and preserves code indentation", async () => {
    const menu = Array.from(
      { length: 140 },
      (_, i) => `<a href="/menu/${i}">Link</a>`,
    ).join("");
    const input = `<nav>${menu}</nav><main><pre>if enabled:\n    run()</pre>
      <span style="display: none">invisible</span><a href="next">Read on</a></main>`;
    const doc = await fromResponse(response(input)).fetchDocument(url);
    expect(doc.text).toBe("if enabled:\n    run()\nRead on");
    expect(doc.links).toHaveLength(128);
    expect(doc.links[0]?.url).toBe("https://publisher.example/story/next");
  });

  test("title and script alone are not readable page text", async () => {
    const page = await fromResponse(
      response("<title>Only title</title><script>source()</script>"),
    ).fetchPage(url);
    expect(page.title).toBe("Only title");
    expect(page.text).toBe("");
  });

  test("uses a declared Hebrew charset through compressed content and a meta fallback", async () => {
    const hebrew = Buffer.from([0xf9, 0xec, 0xe5, 0xed]);
    const body = gzipSync(
      Buffer.concat([
        Buffer.from('<meta charset="windows-1255"><p>'),
        hebrew,
        Buffer.from("</p>"),
      ]),
    );
    const service = fromResponse(
      response(body, "text/html", {
        headers: { "content-type": "text/html", "content-encoding": "gzip" },
      }),
    );
    expect(await service.fetchDocument(url)).toMatchObject({
      text: "שלום",
      bytesRead: body.length,
    });
    const plain = await fromResponse(
      response(hebrew, "text/plain; charset=windows-1255"),
    ).fetchPage(url);
    expect(plain.text).toBe("שלום");
    const preferred = await fromResponse(
      response(
        '<meta charset="windows-1255"><main>שלום</main>',
        "text/html; charset=utf-8",
      ),
    ).fetchDocument(url);
    expect(preferred.text).toBe("שלום");
  });

  test("rejects unsupported encodings and oversized decompression without returning gibberish", async () => {
    const unknown = fromResponse(
      response("content", "text/plain; charset=unknown"),
    );
    await expect(unknown.fetchPage(url)).rejects.toMatchObject({
      code: "web_response_unsupported",
    });
    const oversized = gzipSync("a".repeat(WEB_LIMITS.responseBytes + 1));
    await expect(
      fromResponse(response(oversized, "text/plain")).fetchDocument(url),
    ).rejects.toMatchObject({ code: "web_response_invalid" });
  });

  test("preserves the legacy page bound and retains more text for document windows", async () => {
    const text = "a".repeat(14_000) + "detail" + "b".repeat(150_000);
    const service = fromResponse(response(text, "text/plain"));
    const page = await service.fetchPage(url);
    const doc = await service.fetchDocument(url);
    expect(page.text).toHaveLength(12_000);
    expect(page.partialContent).toBe(true);
    expect(page.text).not.toContain("detail");
    expect(doc.text).toHaveLength(150_000);
    expect(doc.text).toContain("detail");
    expect(doc.textTruncated).toBe(true);
    expect(doc.partialContent).toBe(true);
  });

  test("never splits a Unicode character at the stored document boundary", async () => {
    const body = "a".repeat(149_999) + "😀more";
    const doc = await fromResponse(response(body, "text/plain")).fetchDocument(
      url,
    );
    expect(doc.text).toBe("a".repeat(149_999));
    expect(doc.textTruncated).toBe(true);
  });

  test("distinguishes transport partial content from a clipped text window", async () => {
    const body = Buffer.from("tail אב").subarray(0, -1);
    const page = await fromResponse(
      response(body, "text/plain", { partialContent: true }),
    ).fetchDocument(url);
    expect(page).toMatchObject({
      text: "tail א",
      partialContent: true,
      textTruncated: false,
    });
  });

  test("stops parsing excessive nesting and marks the retained prefix incomplete", async () => {
    const html = "<main>Prefix" + "<div>".repeat(70_000) + "Tail";
    const doc = await fromResponse(response(html)).fetchDocument(url);
    expect(doc).toMatchObject({
      text: "Prefix",
      textTruncated: true,
      partialContent: true,
    });
  });
});
