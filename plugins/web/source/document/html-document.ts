import { Parser } from "htmlparser2";
import {
  boundText,
  sanitizeJsonText,
} from "../../../../src/plugin-sdk/index.js";
import { WEB_LIMITS } from "../limits.js";
import { hiddenElement } from "./hidden-element.js";
import { collectDocumentLinks } from "./document-links.js";
import type { MarkupElement } from "../light/discovery/markup-tree.js";
import { readOriginDates } from "../light/discovery/origin-dates.js";

const MAX_DEPTH = 128;
const MAX_ELEMENTS = 65_536;
const MAX_META = 256;
const BLOCKS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tr",
  "ul",
]);

function shortLabel(text: string): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  return sanitizeJsonText(
    boundText(normalized, {
      maxChars: WEB_LIMITS.upstreamTitleChars,
      marker: "...",
    }).text,
  );
}

function documentLines() {
  const lines: string[] = [];
  const fragments: string[] = [];
  let preformatted = false;
  function endLine() {
    if (!fragments.length) return;
    const text = fragments.join("");
    const line = preformatted ? text : text.replace(/\s+/gu, " ").trim();
    if (line.trim()) lines.push(line);
    fragments.length = 0;
    preformatted = false;
  }
  return {
    append(text: string, preserve: boolean) {
      if (text === "\n" && !preserve) return endLine();
      if (preserve) preformatted = true;
      fragments.push(text);
    },
    finish() {
      endLine();
      return lines.join("\n");
    },
  };
}

/** Stream visible text in document order without materializing an unbounded DOM. */
export function extractHtmlDocument(html: string, documentUrl?: string) {
  const body = documentLines();
  const primary = documentLines();
  const title: string[] = [];
  const metadata: MarkupElement[] = [];
  const links = documentUrl
    ? collectDocumentLinks(documentUrl, shortLabel)
    : undefined;
  let depth = 0;
  let elements = 0;
  let hiddenDepth = 0;
  let chromeDepth = 0;
  let primaryDepth = 0;
  let titleDepth = 0;
  let headDepth = 0;
  let preDepth = 0;
  let rowHasCell = false;
  let truncated = false;

  function append(text: string, preserve = false) {
    if (chromeDepth || headDepth) return;
    const target = primaryDepth ? primary : body;
    target.append(text, preserve);
  }

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        depth += 1;
        elements += 1;
        if (depth > MAX_DEPTH || elements > MAX_ELEMENTS) {
          truncated = true;
          parser.pause();
          return;
        }
        if (hiddenDepth) return;
        if (hiddenElement(name, attrs)) {
          hiddenDepth = depth;
          return;
        }
        if (name === "head") headDepth = depth;
        if (name === "title") titleDepth = depth;
        if (documentUrl && name === "meta" && metadata.length < MAX_META)
          metadata.push({ name, attributes: attrs, children: [] });
        if (
          !chromeDepth &&
          (name === "nav" || name === "footer" || name === "aside")
        )
          chromeDepth = depth;
        if (
          !primaryDepth &&
          (name === "main" || name === "article" || attrs.role === "main")
        )
          primaryDepth = depth;
        links?.start(name, attrs, !!primaryDepth && !chromeDepth);
        if (BLOCKS.has(name)) append("\n");
        if (name === "li") append("- ");
        if (name === "pre") preDepth = depth;
        if (name === "tr") rowHasCell = false;
        if (name === "td" || name === "th") {
          if (rowHasCell) append(" | ");
          rowHasCell = true;
        }
      },
      ontext(text) {
        if (hiddenDepth) return;
        if (titleDepth) {
          title.push(text);
          return;
        }
        links?.append(text);
        append(preDepth ? text : text.replace(/\s+/gu, " "), !!preDepth);
      },
      onclosetag(name) {
        if (!hiddenDepth && name === "a") links?.finish();
        if (!hiddenDepth && BLOCKS.has(name)) append("\n");
        if (hiddenDepth === depth) hiddenDepth = 0;
        if (chromeDepth === depth) chromeDepth = 0;
        if (primaryDepth === depth) primaryDepth = 0;
        if (headDepth === depth) headDepth = 0;
        if (titleDepth === depth) titleDepth = 0;
        if (preDepth === depth) preDepth = 0;
        depth -= 1;
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return {
    title: shortLabel(title.join("")),
    text: primary.finish() || body.finish(),
    links: links?.entries() ?? Object.freeze([]),
    truncated,
    ...readOriginDates(metadata),
  };
}
