import { describe, expect, test } from "vitest";
import { parseLightDocument } from "../../../../plugins/web/source/light/documents/extract-document.js";
import { fixtureResponse } from "./search-fixture.js";

function parseFeed(xml: string) {
  return parseLightDocument(
    fixtureResponse("https://publisher.example/feed", xml, {
      contentType: "application/rss+xml",
    }),
    8,
  );
}

describe("Feed declarations and embedded publisher HTML", () => {
  test("keeps article links when a CDATA excerpt contains a disallowed HTML document declaration", () => {
    const feed = parseFeed(
      [
        "<rss><channel>",
        "<item><title>Observation</title><link>/observation</link>",
        '<description><![CDATA[<!DOCTYPE html PUBLIC "Legacy" "https://unused.example/html.dtd"><p>Optional excerpt</p>]]></description>',
        "</item>",
        "<item><title>Report</title><link>/report</link><description>Ordinary summary</description></item>",
        "</channel></rss>",
      ].join(""),
    );
    expect(feed.links).toEqual([
      {
        title: "Observation",
        url: "https://publisher.example/observation",
        kind: "page",
      },
      {
        title: "Report",
        url: "https://publisher.example/report",
        kind: "page",
        text: "Ordinary summary",
      },
    ]);
  });

  test("accepts inert declarations in CDATA without treating them as XML declarations", () => {
    const feed = parseFeed(
      [
        "<rss><channel>",
        "<item><title>Observation</title><link>/observation</link>",
        "<description><![CDATA[<!DOCTYPE html><p>Report excerpt</p>]]></description>",
        "</item>",
        "</channel></rss>",
      ].join(""),
    );
    expect(feed.links[0]?.text).toBe("Report excerpt");
  });

  test.each([
    "<!DOCTYPE html>",
    "<!DOCTYPE rss>",
    '<!DOCTYPE rss SYSTEM "https://unused.example/rss.dtd">',
    '<!ENTITY x "inactive">',
  ])(
    "still rejects actual XML declarations, including after inert text: %s",
    (declaration) => {
      const xml =
        "<!-- publisher export -->" + declaration + "<rss><channel/></rss>";
      expect(() => parseFeed(xml)).toThrowError(
        expect.objectContaining({ code: "web_response_invalid" }),
      );
    },
  );
});
