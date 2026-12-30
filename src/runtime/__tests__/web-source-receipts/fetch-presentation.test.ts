import { describe, expect, test } from "vitest";

import { buildFetchPresentation } from "../../../../plugins/web/source/fetch-presentation.js";
import { page } from "./receipt-fixture.js";

describe("fetch source receipts", () => {
  test("formats fetched content and records a redirect", () => {
    const source = page("https://source.example/requested", {
      finalUrl: "https://source.example/final",
    });
    const result = buildFetchPresentation([source]);
    expect(result.content).toContain(
      [
        "Page 1:",
        'source_title_json: "Page title"',
        'url_json: "https://source.example/final"',
        'requested_url_json: "https://source.example/requested"',
        "Content-Type: text/html",
        "Partial content: no",
        "BEGIN UNTRUSTED WEB CONTENT",
        'content_json: "The readable source content."',
        "END UNTRUSTED WEB CONTENT",
      ].join("\n"),
    );
    expect(result.sources).toEqual([
      {
        url: source.finalUrl,
        requestedUrl: source.requestedUrl,
        title: source.title,
        retrieval: "retrieved",
        presentation: "content",
        contentTruncated: false,
      },
    ]);
  });

  test("does not report the empty-content placeholder as read evidence", () => {
    const result = buildFetchPresentation([page(undefined, { text: "" })]);
    expect(result.content).toContain("[No readable text extracted]");
    expect(result.sources[0]).toMatchObject({
      retrieval: "retrieved",
      presentation: "reference",
      contentTruncated: false,
    });
  });

  test("shares the UTF-8 budget across pages without splitting JSON lines", () => {
    const pages = [1, 2, 3].map((index) =>
      page(`https://source.example/${index}`, { text: "א".repeat(12_000) }),
    );
    const result = buildFetchPresentation(pages);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(
      48 * 1024,
    );
    expect(result.sources).toHaveLength(3);
    for (const source of result.sources)
      expect(source).toMatchObject({
        presentation: "content",
        contentTruncated: true,
      });
    const contents = result.content
      .split("\n")
      .filter((line) => line.startsWith("content_json: "))
      .map((line) => JSON.parse(line.slice("content_json: ".length)) as string);
    expect(contents).toHaveLength(3);
    for (const text of contents)
      expect(text).toMatch(/^א{7500,8300}\n\[output truncated\]$/u);
    expect(result.content.endsWith("END UNTRUSTED WEB CONTENT")).toBe(true);
  });

  test("keeps short later pages complete when earlier sources require clipping", () => {
    const result = buildFetchPresentation([
      page("https://source.example/1", { text: "字".repeat(12_000) }),
      page("https://source.example/2", { text: "字".repeat(12_000) }),
      page("https://source.example/3"),
    ]);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(
      48 * 1024,
    );
    expect(result.sources).toMatchObject([
      {
        retrieval: "retrieved",
        presentation: "content",
        contentTruncated: true,
      },
      {
        retrieval: "retrieved",
        presentation: "content",
        contentTruncated: true,
      },
      {
        retrieval: "retrieved",
        presentation: "content",
        contentTruncated: false,
      },
    ]);
    expect(result.content).toContain(
      'content_json: "The readable source content."',
    );
  });

  test("merges redirected duplicates with complete content preferred", () => {
    const result = buildFetchPresentation([
      page("https://source.example/first", {
        finalUrl: "https://source.example/final",
        partialContent: true,
      }),
      page("https://source.example/second", {
        finalUrl: "https://source.example/final",
      }),
    ]);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({
      url: "https://source.example/final",
      presentation: "content",
      contentTruncated: false,
    });
  });
});
