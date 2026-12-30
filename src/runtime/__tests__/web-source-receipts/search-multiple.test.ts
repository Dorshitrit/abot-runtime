import { describe, expect, test, vi } from "vitest";

import { WEB_LIMITS } from "../../../../plugins/web/source/limits.js";
import {
  coverageFor,
  fairSearchHits,
} from "../../../../plugins/web/source/research.js";
import { buildSearchPresentation } from "../../../../plugins/web/source/search-presentation.js";
import type {
  QueryResult,
  SearchOptions,
  SourceFetch,
} from "../../../../plugins/web/source/search-types.js";
import { hit, page } from "./receipt-fixture.js";

function present(
  results: readonly QueryResult[],
  sourceFetches: readonly SourceFetch[],
  options: SearchOptions = {},
) {
  const hits = fairSearchHits(results);
  const coverage = coverageFor({
    results,
    sourceFetches,
    hits,
    outputTruncated: false,
  });
  return buildSearchPresentation({ results, sourceFetches, coverage, options });
}

function fields(content: string, name: string): string[] {
  const prefix = `${name}_json: `;
  return content.split("\n").flatMap((line) => {
    const trimmed = line.trimStart();
    return trimmed.startsWith(prefix)
      ? [JSON.parse(trimmed.slice(prefix.length))]
      : [];
  });
}

function makeQueries(longUrls: boolean): QueryResult[] {
  return Array.from({ length: 5 }, (_, group) => {
    const query = `topic-${group}`;
    const domain = `source${group}.example`;
    const hits = Array.from({ length: 5 }, (_, rank) => {
      const prefix = `https://${domain}/${rank}/`;
      return hit(rank, {
        query,
        domain,
        url: longUrls ? prefix.padEnd(1024, "x") : prefix,
        snippet: 'ש🧪字\n"'.repeat(130),
      });
    });
    return { query, hits };
  });
}

describe("search evidence allocation across queries", () => {
  test.each([true, false])(
    "covers all queries before growing source excerpts (long URLs: %s)",
    (longUrls) => {
      const results = makeQueries(longUrls);
      const hits = fairSearchHits(results);
      const reference = vi.fn(
        (url: string) =>
          `src-${hits.findIndex((source) => source.url === url)}`,
      );
      const sourceFetches = hits.slice(0, 6).map((source) => ({
        hit: source,
        page: page(source.url, { text: '字\u2028\u2029"🧪'.repeat(1900) }),
      }));
      const result = present(results, sourceFetches, { reference, page: 3 });
      const urls = fields(result.content, "url");
      const visible = result.sources.filter(
        (entry) => entry.presentation !== "omitted",
      );
      expect(urls.slice(0, 5)).toEqual(results.map(({ hits }) => hits[0]!.url));
      expect(urls).toEqual(visible.map((entry) => entry.url));
      expect(new Set(urls).size).toBe(urls.length);
      expect(reference.mock.calls).toEqual(urls.map((url) => [url]));
      expect(fields(result.content, "source_id")).toEqual(
        urls.map(
          (url) => `src-${hits.findIndex((source) => source.url === url)}`,
        ),
      );
      expect(result.content.match(/^Q\d status: matches/gmu)).toHaveLength(5);
      for (const [index, query] of results.entries()) {
        const missing = query.hits.filter(
          (source) => !urls.includes(source.url),
        );
        expect(result.content).toContain(
          `Q${index + 1} status: matches found: 5 omitted: ${missing.length}`,
        );
      }
      expect(result.content).toContain("page: 3");
      expect(result.content).not.toContain("coverage_status");
      expect(fields(result.content, "snippet")).toHaveLength(visible.length);
      expect(fields(result.content, "content")).toHaveLength(6);
      expect(result.content).not.toContain("�");
      expect(result.content.length).toBeLessThanOrEqual(WEB_LIMITS.outputChars);
      expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(
        WEB_LIMITS.outputBytes,
      );
      expect(result.coverage.outputTruncated).toBe(true);
      expect(result.sources).toHaveLength(25);
      expect(visible.every((receipt) => receipt.contentTruncated)).toBe(true);
      if (longUrls) {
        expect(urls.length).toBeLessThan(25);
        expect(result.coverage.coverageStatus).toBe("partial");
        return;
      }
      expect(urls).toHaveLength(25);
      expect(result.coverage.coverageStatus).toBe("partial");
    },
  );

  test("exposes the same URL, ID and body once with memberships, even across an empty or failed query", () => {
    const first = hit(1, {
      publishedAt: "2025-05-02",
      fetchedAt: "2026-01-09",
    });
    const reference = vi.fn(() => "id-1");
    const result = present(
      [
        { query: "one", hits: [first] },
        { query: "two", hits: [], error: "HTTP 429\nQ5 status: matches" },
        { query: "three", hits: [] },
        { query: "four", hits: [{ ...first, query: "four" }] },
      ],
      [{ hit: first, page: page(first.url) }],
      { reference },
    );
    expect(reference).toHaveBeenCalledExactlyOnceWith(first.url);
    expect(fields(result.content, "url")).toEqual([first.url]);
    expect(fields(result.content, "source_id")).toEqual(["id-1"]);
    expect(fields(result.content, "content")).toEqual([page().text]);
    expect(fields(result.content, "published_at")).toEqual([first.publishedAt]);
    expect(fields(result.content, "fetched_at")).toEqual([first.fetchedAt]);
    expect(result.content).toContain("queries: Q1,Q4");
    expect(result.content).toContain("Q2 status: failed");
    expect(result.content).toContain("Q3 status: empty");
    expect(result.content.match(/^Q\d status:/gmu)).toHaveLength(4);
    expect(fields(result.content, "error")).toEqual([
      "HTTP 429\nQ5 status: matches",
    ]);
  });

  test("discovery exposes snippets, never the retrieved body, with accurate provenance", () => {
    const first = hit(1);
    const second = hit(2, { snippet: "" });
    const result = present(
      [{ query: "topic", hits: [first, second] }],
      [first, second].map((item) => ({ hit: item, page: page(item.url) })),
      { discoveryOnly: true },
    );
    expect(fields(result.content, "content")).toEqual([]);
    expect(result.content).not.toContain(page().text);
    expect(fields(result.content, "snippet")).toEqual([first.snippet]);
    expect(result.sources).toMatchObject([
      {
        retrieval: "retrieved",
        presentation: "snippet",
        contentTruncated: false,
      },
      {
        retrieval: "retrieved",
        presentation: "reference",
        contentTruncated: false,
      },
    ]);
    expect(result.content).toContain(
      "readable_sources: 2 page_bodies_shown: 0",
    );
    expect(result.coverage).toMatchObject({
      coverageStatus: "weak",
      outputTruncated: false,
    });
  });

  test("distinguishes all readable origin records from the subset selected for presentation", () => {
    const hits = [hit(0), hit(1), hit(2)];
    const results = [{ query: "topic", hits }];
    const sourceRetrievals = hits.map((item) => ({
      hit: item,
      page: page(item.url),
    }));
    const sourceFetches = sourceRetrievals.slice(0, 1);
    const result = buildSearchPresentation({
      results,
      sourceRetrievals,
      sourceFetches,
      coverage: coverageFor({
        results,
        hits,
        sourceFetches,
        outputTruncated: false,
      }),
    });
    expect(result.content).toContain(
      "readable_sources: 3 page_bodies_shown: 1",
    );
    expect(result.coverage.sourceFetchesAttempted).toBe(1);
    expect(result.sources.map(({ presentation }) => presentation)).toEqual([
      "content",
      "snippet",
      "snippet",
    ]);
    expect(
      result.sources.every(({ retrieval }) => retrieval === "retrieved"),
    ).toBe(true);
  });

  test("counts readable bodies only and downgrades evidence missing a query", () => {
    const hits = makeQueries(false).map(({ hits }) => ({
      ...hits[0]!,
      snippet: "short",
    }));
    const pages = hits.slice(0, 3).map((item) => ({
      hit: item,
      page: page(item.url, { text: "x".repeat(600) }),
    }));
    const first = { query: "covered", hits: hits.slice(0, 3) };
    const second = { query: "uncovered", hits: hits.slice(3) };
    expect(present([first], pages).coverage.coverageStatus).toBe("sufficient");
    expect(present([first, second], pages).coverage.coverageStatus).toBe(
      "partial",
    );
    const empty = pages.map((entry) => ({
      hit: entry.hit,
      page: page(entry.hit.url, { text: "\n  " }),
    }));
    const shown = present([first], empty);
    expect(shown.coverage).toMatchObject({
      coverageStatus: "weak",
      readableSources: 0,
      readableChars: 0,
      failedSourceFetches: 0,
    });
    expect(
      shown.sources.every(({ presentation }) => presentation === "snippet"),
    ).toBe(true);
  });
});
