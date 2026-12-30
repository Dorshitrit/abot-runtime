import { describe, expect, test } from "vitest";
import { parseLightDocument } from "../../../../plugins/web/source/light/documents/extract-document.js";
import { rankLinkedSites } from "../../../../plugins/web/source/light/ranking/linked-sites.js";
import { fixtureResponse } from "./search-fixture.js";

const start = "https://start.example/index";
const next = "https://another.example/links";

function page(url: string, links: [string, string][]) {
  const body = links
    .map(([href, label]) => `<a href="${href}">${label}</a>`)
    .join("");
  return parseLightDocument(fixtureResponse(url, `<main>${body}</main>`), 64);
}

describe("Light outgoing site selection", () => {
  test("selects the most relevant page per new host across all starts", () => {
    const pages = [
      page(start, [
        [next + "/private", "Mars astronomy survey"],
        ["/mars", "Mars astronomy"],
        ["https://events.example/a", "Mars"],
        ["https://journal.example/astronomy", "Mars"],
        ["https://unrelated.example/?q=astronomy", "Archives"],
      ]),
      page(next, [
        ["https://events.example/b", "Astronomy of Mars"],
        ["https://events.example./c", "Mars"],
      ]),
    ];
    expect(rankLinkedSites("Mars astronomy", [start, next], pages)).toEqual([
      {
        url: "https://events.example/b",
        linkedFrom: next,
        title: "Astronomy of Mars",
      },
      {
        url: "https://journal.example/astronomy",
        linkedFrom: start,
        title: "Mars",
      },
    ]);
  });

  test("matches Hebrew labels and encoded paths, excluding insecure destinations", () => {
    const path = "https://site.example/" + encodeURIComponent("חלל");
    const links = page(start, [
      ["http://insecure.example/", "מחקר חלל"],
      ["https://other.example:8080/", "מחקר חלל"],
      ["https://lab.example/index", "מחקר חָלָל"],
      [path, "פרטים"],
    ]);
    expect(
      rankLinkedSites("מחקר חלל", [start], [links]).map((link) => link.url),
    ).toEqual(["https://lab.example/index", path]);
    expect(rankLinkedSites("geology", [start], [links])).toEqual([]);
  });
});
