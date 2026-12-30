import { describe, expect, test, vi } from "vitest";
import { WebPluginError } from "../../../plugins/web/source/errors.js";
import { buildBatchPresentation } from "../../../plugins/web/source/fetch-presentation.js";
import { createWebFetchService } from "../../../plugins/web/source/fetch-service.js";
import type { PublicHttpRequest } from "../../../plugins/web/source/public-http.js";

const urls = [
  "https://one.example/",
  "https://two.example/",
  "https://three.example/",
];

function page(url: string, body = Buffer.from("Useful page")) {
  return {
    requestedUrl: url,
    finalUrl: url,
    status: 200,
    headers: { "content-type": "text/plain" },
    body,
    bytesRead: body.length,
    partialContent: false,
  };
}

describe("independent document outcomes", () => {
  test("keeps successes, statuses and order across an HTTP failure and a timeout", async () => {
    const get = vi.fn(async ({ url }: PublicHttpRequest) => {
      if (url === urls[0]) return { ...page(url), status: 403 };
      if (url === urls[2])
        throw new WebPluginError("web_request_timed_out", "Request timed out.");
      return page(url);
    });
    const outcomes = await createWebFetchService({ get }).fetchBatch(urls);
    expect(get).toHaveBeenCalledTimes(3);
    expect(outcomes).toMatchObject([
      { url: urls[0], errorCode: "web_fetch_http_error" },
      { url: urls[1], page: { text: "Useful page" } },
      { url: urls[2], errorCode: "web_request_timed_out" },
    ]);
    const { content, sources } = buildBatchPresentation(outcomes);
    expect(content).toContain("HTTP 403");
    expect(content).toContain("Useful page");
    expect(content).toContain("Request timed out.");
    expect(sources).toMatchObject([
      { url: urls[0], retrieval: "failed", presentation: "reference" },
      { url: urls[1], retrieval: "retrieved", presentation: "content" },
      { url: urls[2], retrieval: "failed", presentation: "reference" },
    ]);
  });

  test("retains all per-target failures without revealing unknown exceptions", async () => {
    const service = createWebFetchService({
      get: async () => {
        throw new Error("sensitive internal details");
      },
    });
    const outcomes = await service.fetchBatch(urls);
    expect(outcomes).toHaveLength(urls.length);
    expect(outcomes.every((outcome) => "errorCode" in outcome)).toBe(true);
    expect(JSON.stringify(outcomes)).not.toContain("sensitive");
    expect(
      buildBatchPresentation(outcomes).sources.every(
        (source) => source.retrieval === "failed",
      ),
    ).toBe(true);
  });

  test("caller abort remains terminal even when some targets have settled", async () => {
    const controller = new AbortController();
    const service = createWebFetchService({
      get: async ({ url }) => {
        if (url === urls[2]) {
          await Promise.resolve();
          controller.abort();
        }
        return page(url);
      },
    });
    await expect(
      service.fetchBatch(urls, controller.signal),
    ).rejects.toMatchObject({ code: "web_request_aborted" });
  });

  test("preserves complete escaped JSON and Unicode when clipping large siblings", async () => {
    const body = Buffer.from('😀"\\\n\u2028'.repeat(5000));
    const service = createWebFetchService({
      get: async ({ url }) =>
        page(url, url === urls[1] ? Buffer.from("short") : body),
    });
    const outcomes = await service.fetchBatch(urls);
    const { content, sources } = buildBatchPresentation(outcomes);
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(48 * 1024);
    expect(sources.map((source) => source.contentTruncated)).toEqual([
      true,
      false,
      true,
    ]);
    const contents = content
      .split("\n")
      .filter((line) => line.startsWith("content_json: "))
      .map((line) => JSON.parse(line.slice("content_json: ".length)) as string);
    expect(contents).toHaveLength(3);
    expect(contents[1]).toBe("short");
    for (const index of [0, 2]) {
      expect(contents[index]).toContain("😀");
      expect(contents[index]).not.toContain("\ufffd");
      expect(contents[index]).toContain("[output truncated]");
    }
  });
});
