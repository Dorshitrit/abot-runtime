import { WebPluginError } from "../errors.js";
import { quoteUntrusted } from "../untrusted-text.js";
import type { OpenDocument } from "./store.js";

export type LineWindow = Readonly<{
  rows: readonly string[];
  next?: number;
  matches?: number;
  links?: boolean;
  incomplete: boolean;
}>;

function checkStart(start: number, total: number) {
  if (!Number.isSafeInteger(start) || start < 1 || start > total)
    throw new WebPluginError(
      "web_reference_invalid",
      "The requested position exceeds the available document.",
    );
}

function lineRow(doc: OpenDocument, index: number) {
  return "L" + (index + 1) + " " + quoteUntrusted(doc.lines[index]!);
}

function readWindow(
  start: number,
  stop: number,
  total: number,
  budget: number,
  render: (index: number) => string,
) {
  checkStart(start, stop);
  const rows: string[] = [];
  let i = start - 1;
  for (; i < stop; i++) {
    const line = render(i);
    if (line.length + 1 > budget) break;
    budget -= line.length + 1;
    rows.push(line);
  }
  if (!rows.length)
    throw new WebPluginError(
      "web_document_limit",
      "The requested row exceeds the output limit.",
    );
  return {
    rows,
    next: i < total ? i + 1 : undefined,
    incomplete: start > 1 || i < total,
  };
}

export function readLines(
  doc: OpenDocument,
  start: number,
  end: number | undefined,
  budget: number,
): LineWindow {
  const total = doc.lines.length;
  return readWindow(
    start,
    Math.min(end ?? total, total),
    total,
    budget,
    (index) => lineRow(doc, index),
  );
}

export function readLinks(
  doc: OpenDocument,
  start: number,
  budget: number,
): LineWindow {
  const count = doc.page.links.length;
  const window = readWindow(start, count, count, budget, (index) =>
    linkRow(doc, index),
  );
  return { ...window, incomplete: true, links: true };
}

function linkRow(doc: OpenDocument, index: number) {
  const link = doc.page.links[index]!;
  return (
    "Link " +
    (index + 1) +
    " " +
    quoteUntrusted(link.title) +
    " " +
    quoteUntrusted(link.url)
  );
}

// A publisher may list article headlines on an index page. Surface exact
// matching anchor labels separately from the article text without fetching them.
function linkMatches(doc: OpenDocument, needle: string, budget: number) {
  const rows: string[] = [];
  for (const [index, link] of doc.page.links.entries()) {
    if (!normalized(link.title).includes(needle)) continue;
    const row = "Matching label (not opened): " + linkRow(doc, index);
    if (row.length + 1 > budget) continue;
    rows.push(row);
    budget -= row.length + 1;
    if (rows.length === 3) break;
  }
  return rows;
}

function normalized(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
}

type Span = Readonly<{ first: number; last: number }>;

/** Map the normalized string back to numbered lines. Real breaks count as
 * whitespace. A display wrap preserves the original presence or absence of a space. */
function* matchingLines(
  doc: OpenDocument,
  start: number,
  needle: string,
): Generator<Span> {
  const chunks: string[] = [];
  const segments: { index: number; offset: number }[] = [];
  let length = 0;
  let trailingSpace = false;
  for (let i = start - 1; i < doc.lines.length; i++) {
    const current = normalized(doc.lines[i]!);
    const line = current.trim();
    if (!line) {
      trailingSpace = true;
      continue;
    }
    const needsSpace =
      !doc.continuations.has(i) || trailingSpace || current.startsWith(" ");
    if (length && needsSpace) {
      chunks.push(" ");
      length++;
    }
    segments.push({ index: i, offset: length });
    chunks.push(line);
    length += line.length;
    trailingSpace = current.endsWith(" ");
  }
  const haystack = chunks.join("");
  let first = 0;
  let last = 0;
  while (first < segments.length) {
    const position = haystack.indexOf(needle, segments[first]!.offset);
    if (position < 0) return;
    while (
      first + 1 < segments.length &&
      segments[first + 1]!.offset <= position
    )
      first++;
    last = Math.max(last, first);
    while (
      last + 1 < segments.length &&
      segments[last + 1]!.offset < position + needle.length
    )
      last++;
    yield { first: segments[first]!.index, last: segments[last]!.index };
    first++;
  }
}

function renderSpan(
  doc: OpenDocument,
  first: number,
  last: number,
  budget: number,
) {
  const rows: string[] = [];
  for (let i = first; i <= last; i++) {
    const row = lineRow(doc, i);
    if (row.length + 1 > budget) return undefined;
    budget -= row.length + 1;
    rows.push(row);
  }
  return { rows, remaining: budget };
}

/** Count matching starting lines. Emit each numbered line once, preferring
 * complete matches over surrounding context. Resume at the first unshown match. */
export function findLines(
  doc: OpenDocument,
  start: number,
  text: string,
  budget: number,
): LineWindow {
  checkStart(start, doc.lines.length);
  const needle = normalized(text).trim();
  if (!needle) throw new TypeError("A non-empty search phrase is required.");
  const rows: string[] = [];
  const related = linkMatches(
    doc,
    needle,
    Math.min(1000, Math.floor(budget / 5)),
  );
  const reserve = related.reduce((sum, row) => sum + row.length + 1, 0);
  let through = start - 2;
  let matches = 0;
  for (const { first, last } of matchingLines(doc, start, needle)) {
    // A short line beginning with the requested phrase is often a heading.
    // Preserve the explanation below it. In-text references need less context.
    const leading = normalized(doc.lines[first]!).trimStart();
    const heading = leading.length <= 120 && leading.startsWith(needle);
    let to = last;
    let context: ReturnType<typeof renderSpan>;
    for (const [before, after] of [
      [1, heading ? 16 : 4],
      [1, 1],
    ] as const) {
      const from = Math.max(through + 1, first - before);
      to = Math.min(doc.lines.length - 1, last + after);
      context = renderSpan(doc, from, to, budget - reserve);
      if (context) break;
    }
    const group =
      context ?? renderSpan(doc, Math.max(through + 1, first), last, budget);
    if (!group && matches) {
      if (budget >= reserve) rows.push(...related);
      return { rows, matches, next: first + 1, incomplete: true };
    }
    if (!group)
      throw new WebPluginError(
        "web_document_limit",
        `The full match exceeds the output limit. Read lines ${first + 1} through ${last + 1}.`,
      );
    rows.push(...group.rows);
    budget = group.remaining;
    through = Math.max(through, context ? to : last);
    matches++;
  }
  if (matches && budget >= reserve) rows.push(...related);
  return { rows, matches, incomplete: true };
}
