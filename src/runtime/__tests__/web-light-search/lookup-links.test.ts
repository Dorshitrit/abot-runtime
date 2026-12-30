import { describe, expect, test } from "vitest";
import { parseLightDocument } from "../../../../plugins/web/source/light/documents/extract-document.js";
import {
  mergeLookupLinks,
  rankLookupLinks,
} from "../../../../plugins/web/source/light/ranking/lookup-links.js";
import { fixtureResponse } from "./search-fixture.js";

const start = "https://start.example/index";
const next = "https://journal.example/";

function linkedPage(body: string, url = start) {
  return parseLightDocument(
    fixtureResponse(url, `<main>${body}</main>`),
    64,
    true,
  );
}

describe("Light fast lookup links", () => {
  test("a precise navigation label and path can answer a long query on a chosen site", () => {
    const page = linkedPage(
      '<a href="/downloads">Download</a><a href="/news">Download</a><a href="/download/example">Download example</a>',
    );
    const queries = ["audio editing application download instructions"];
    expect(
      rankLookupLinks(queries, [start], [page], {}).map((link) => link.url),
    ).toEqual(["https://start.example/downloads"]);
    expect(rankLookupLinks(queries, [start], [page], {}, true)).toEqual([]);
  });

  test("finds related navigation labels without matching every mention of the publisher", () => {
    const page = linkedPage(
      '<a href="/cases">Lighthouse users</a><a href="/help">Install</a><a href="/releases">Downloads</a>',
      "https://lighthouse.example/",
    );
    const find = (query: string) =>
      rankLookupLinks([query], [], [page], {}).map((link) => link.url);
    expect(find("lighthouse installation guide")).toEqual([
      "https://lighthouse.example/help",
    ]);
    expect(find("download lighthouse")).toEqual([
      "https://lighthouse.example/releases",
    ]);
    expect(find("lighthouse")).toEqual(["https://lighthouse.example/cases"]);
  });

  test("requires more than a generic word for a broad catalog query", () => {
    const page = linkedPage(
      '<a href="/official">Official page</a><a href="https://science.example/">Science project official page</a>',
    );
    const leads = rankLookupLinks(
      ["science project official package documentation"],
      [start],
      [page],
      {},
      true,
    );
    expect(leads.map((lead) => lead.url)).toEqual(["https://science.example/"]);
  });

  test("uses a matching host only to break a tie between visible matches", () => {
    const page = linkedPage(
      '<a href="/article">Space</a><a href="https://space.example/">Space</a><a href="https://space.example/more">Home</a>',
    );
    expect(
      rankLookupLinks(["space"], [start], [page], {}).map((lead) => lead.url),
    ).toEqual(["https://space.example/", "https://start.example/article"]);
  });

  test("shares host limits and URL identity across separately ranked scopes", () => {
    const lead = (url: string) => ({ url, linkedFrom: start, title: "Mars" });
    const first = Object.freeze([
      lead(next + "a"),
      lead(next + "b"),
      lead("https://news.example/"),
    ]);
    const second = Object.freeze([
      lead("https://JOURNAL.example.:443/a#section"),
      lead("https://journal.example./c"),
      lead("https://labs.example/"),
    ]);
    expect(mergeLookupLinks([first, second])).toEqual([
      first[0],
      second[1],
      first[2],
      second[2],
    ]);
  });

  test("uses only visible anchor or path terms, preserving the destination query", () => {
    const page = linkedPage(`
      <a href="/study?edition=1#part">מחקר חָלָל</a>
      <a href="${next}חלל">פרטים נוספים</a>
      <a href="https://space.example/">Home</a>
      <a href="/?search=space">More</a>
      <a href="/other#research">Index</a>
      <a href="/notes" title="space">Notes</a>
      <a hidden href="/hidden">Space</a>
      <a href="/sponsored" rel="sponsored">Space</a>
      <a href="/space">→</a>
    `);
    expect(rankLookupLinks(["מחקר חלל"], [start], [page], {})).toEqual([
      {
        url: "https://start.example/study?edition=1",
        title: "מחקר חָלָל",
        linkedFrom: start,
      },
      {
        url: next + encodeURIComponent("חלל"),
        title: "פרטים נוספים",
        linkedFrom: start,
      },
    ]);
  });

  test("skips starting and resolved pages, unsafe URLs, and oversized destinations", () => {
    const page = linkedPage(
      `
      <a href="https://START.example.:443/index#section">Mars</a>
      <a href="/final">Mars</a>
      <a href="${next}">Mars</a>
      <a href="http://journal.example/x">Mars</a>
      <a href="https://journal.example:8443/x">Mars</a>
      <a href="https://127.0.0.1/x">Mars</a>
      <a href="/${"x".repeat(1024)}">Mars</a>
    `,
      "https://start.example/final",
    );
    const other = linkedPage("Mars", next);
    expect(rankLookupLinks(["Mars"], [start], [page, other], {})).toEqual([]);
  });

  test("deduplicates across sources by URL, keeps the strongest label and caps each host at two", () => {
    const first = linkedPage(`
      <a href="${next}a#part">Mars</a>
      <a href="${next}b">Mars astronomy</a>
      <a href="https://journal.example./c">Mars Mars Mars</a>
    `);
    const second = linkedPage(
      `
      <a href="https://JOURNAL.example:443/a">Mars astronomy</a>
      <a href="https://news.example/a">Mars</a>
    `,
      next,
    );
    const rank = (pages: (typeof first)[]) =>
      rankLookupLinks(["Mars astronomy"], [start, next], pages, {});
    const leads = rank([first, second]);
    expect(leads).toEqual(rank([second, first]));
    expect(leads.map(({ url }) => url)).toEqual([
      next + "a",
      next + "b",
      "https://news.example/a",
    ]);
    expect(leads[0]).toEqual({
      url: next + "a",
      title: "Mars astronomy",
      linkedFrom: next,
    });
  });

  test("shares the leading positions across queries and skips duplicates in each turn", () => {
    const page = linkedPage(`
      <a href="/mars">Mars astronomy telescope</a>
      <a href="/observatory">Mars</a>
      <a href="${next}observatory">Telescope</a>
      <a href="${next}diary">Mars</a>
    `);
    const leads = rankLookupLinks(
      ["Mars astronomy", "Telescope"],
      [start],
      [page],
      {},
    );
    expect(leads.map(({ url }) => url)).toEqual([
      "https://start.example/mars",
      next + "observatory",
      next + "diary",
      "https://start.example/observatory",
    ]);
    expect(rankLookupLinks(["physics"], [start], [page], {})).toEqual([]);
  });

  test("uses language as a preference within domain filters, with exclusions taking priority", () => {
    const page = linkedPage(`
      <a href="/item">NASA</a>
      <a href="https://blocked.journal.example/item">NASA חלל</a>
      <a href="https://notjournal.example/item">NASA</a>
      <a href="${next}a">NASA releases</a>
      <a href="https://news.journal.example/b">NASA חלל</a>
    `);
    const leads = rankLookupLinks(["NASA"], [start], [page], {
      includeDomains: ["journal.example"],
      excludeDomains: ["blocked.journal.example"],
      language: "he-IL",
      page: 0,
    });
    expect(leads.map(({ title }) => title)).toEqual([
      "NASA חלל",
      "NASA releases",
    ]);
  });

  test("does not reuse the publisher's date for a lead or repeat leads on later pages", () => {
    const page = linkedPage('<a href="/2026-03-05">Research</a>');
    const dated = { ...page, publishedAt: "2026-03-05" };
    for (const options of [
      { from: "2026-03-01" },
      { to: "2026-03-08" },
      { page: 1 },
    ]) {
      expect(rankLookupLinks(["Research"], [start], [dated], options)).toEqual(
        [],
      );
    }
  });
});
