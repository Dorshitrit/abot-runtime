import { describe, expect, test } from "vitest";
import { createWebFetchService } from "../../../plugins/web/source/fetch-service.js";
import { createReadingStore } from "../../../plugins/web/source/reading/store.js";
import {
  findLines,
  readLines,
  readLinks,
} from "../../../plugins/web/source/reading/windows.js";
import {
  fixtureHttp,
  fixtureResponse,
} from "./web-light-search/search-fixture.js";

function document(body: string, contentType = "text/plain") {
  const { httpClient } = fixtureHttp(({ url }) =>
    fixtureResponse(url, body, { contentType }),
  );
  return createReadingStore(
    "owner",
    {},
    createWebFetchService(httpClient),
  ).open("https://publisher.example/report");
}

describe("web document windows", () => {
  test("includes bounded matching link labels without attributing them to a specific line", async () => {
    const doc = await document(
      '<main><a href="/one">Survey results</a><a href="/two">Earlier work</a></main>',
      "text/html",
    );
    const result = findLines(doc, 1, "SURVEY", 4100);
    expect(result.matches).toBe(1);
    const shown = result.rows.join("\n");
    expect(shown).toContain(
      'Matching label (not opened): Link 1 "Survey results" "https://publisher.example/one"',
    );
    expect(shown).not.toContain("https://publisher.example/two");
    expect(shown.length).toBeLessThanOrEqual(4100);
  });

  test("retains the explanation under a matching heading despite many inline references", async () => {
    const references = Array.from({ length: 6 }, (_, index) => [
      "See Appendix B for exceptions.",
      ...Array.from(
        { length: 10 },
        () =>
          "Example " + index + " under the general rules for installations.",
      ),
    ]).flat();
    const doc = await document(
      [
        ...references,
        "Appendix B. Exceptions",
        ...Array.from({ length: 11 }, () => "Details under the heading."),
        "The exception requires independent inspection.",
      ].join("\n"),
    );
    const found = findLines(doc, 1, "Appendix B", 6000);
    expect(found.matches).toBe(7);
    expect(found.rows.join("\n")).toContain("requires independent inspection");
  });

  test("preserves word boundaries across actual newlines, wrapped words and wrapped spaces", async () => {
    const doc = await document(
      [
        "x".repeat(636) + "part" + "icle",
        "bold",
        "face",
        "z".repeat(635) + "word " + "break",
      ].join("\n"),
    );
    const find = (phrase: string) => findLines(doc, 1, phrase, 4100).matches;
    expect(find("particle")).toBe(1);
    expect(find("part icle")).toBe(0);
    expect(find("bold face")).toBe(1);
    expect(find("boldface")).toBe(0);
    expect(find("word break")).toBe(1);
    expect(find("wordbreak")).toBe(0);
  });

  test("preserves full Unicode characters at display wraps", async () => {
    const doc = await document("x".repeat(639) + "🌎hello");
    expect(doc.lines).toEqual(["x".repeat(639), "🌎hello"]);
    expect(findLines(doc, 1, "x🌎hello", 4100).matches).toBe(1);
  });

  test("shows every line of a multi-line match once without crossing the requested start", async () => {
    const doc = await document(
      "skip me\nＡlpha\nbeta\ngamma\nalpha\nbeta\ngamma\nextra",
    );
    const result = findLines(doc, 2, "ALPHA  beta\tGAMMA", 4100);
    expect(result.matches).toBe(2);
    expect(result.rows).toEqual([
      'L2 "Ａlpha"',
      'L3 "beta"',
      'L4 "gamma"',
      'L5 "alpha"',
      'L6 "beta"',
      'L7 "gamma"',
      'L8 "extra"',
    ]);
    expect(findLines(doc, 3, "alpha beta gamma", 4100).matches).toBe(1);
    expect(findLines(doc, 6, "alpha beta gamma", 4100)).toMatchObject({
      rows: [],
      matches: 0,
    });
  });

  test("resumes at each unshown hit even when context cannot fit", async () => {
    const body = "needle " + "x".repeat(625);
    const doc = await document(Array(4).fill(body).join("\n"));
    let position: number | undefined = 1;
    for (let i = 1; i <= 4; i++) {
      const result = findLines(doc, position!, "needle", 700);
      expect(result.matches).toBe(1);
      expect(result.rows).toEqual(["L" + i + " " + JSON.stringify(body)]);
      expect(result.next).toBe(i === 4 ? undefined : i + 1);
      position = result.next;
    }
    expect(() => findLines(doc, 1, "needle", 100)).toThrow(
      expect.objectContaining({ code: "web_document_limit" }),
    );
  });

  test("keeps complete quoted rows and progresses in the smallest three-source budget", async () => {
    const body = "a" + "\u2028".repeat(638) + "b";
    const doc = await document(body + "\n" + body);
    const first = readLines(doc, 1, undefined, 4100);
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0]).not.toContain("\u2028");
    expect(JSON.parse(first.rows[0]!.slice(3))).toBe(body);
    expect(first.next).toBe(2);
    const second = readLines(doc, first.next!, undefined, 4100);
    expect(second.rows).toHaveLength(1);
    expect(JSON.parse(second.rows[0]!.slice(3))).toBe(body);
    expect(second.next).toBeUndefined();
    expect(readLines(doc, 1, 1, 12000).next).toBe(2);
    expect(() => readLines(doc, 1, undefined, 100)).toThrow(
      expect.objectContaining({ code: "web_document_limit" }),
    );
    expect(() => readLines(doc, 3, undefined, 12000)).toThrow(
      expect.objectContaining({ code: "web_reference_invalid" }),
    );
  });

  test("paginates long links as complete URLs", async () => {
    const urls = [1, 2, 3].map(
      (i) => "https://journal.example/" + "a".repeat(3990) + i,
    );
    const doc = await document(
      urls
        .map((url, i) => '<a href="' + url + '">page ' + i + "</a>")
        .join(" "),
      "text/html",
    );
    const first = readLinks(doc, 1, 12000);
    expect(first.next).toBe(3);
    const second = readLinks(doc, first.next!, 12000);
    expect(second.next).toBeUndefined();
    expect([...first.rows, ...second.rows]).toEqual(
      urls.map(
        (url, i) =>
          "Link " + (i + 1) + ' "page ' + i + '" ' + JSON.stringify(url),
      ),
    );
    expect(() => readLinks(doc, 1, 100)).toThrow(
      expect.objectContaining({ code: "web_document_limit" }),
    );
  });
});
