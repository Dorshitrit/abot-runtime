import { estimateTextTokens } from "../../context/token-estimator.js";
import type { ExecutionResultBudget } from "./capability-result-budget.js";

const MATCH_CONTEXT_CHARACTERS = 192;

export function countResultLines(text: string): number {
  let count = 0;
  for (let start = 0; start < text.length; count++) {
    const newline = text.indexOf("\n", start);
    if (newline < 0) return count + 1;
    start = newline + 1;
  }
  return count;
}

function endOfLine(text: string, start: number): number {
  const newline = text.indexOf("\n", start);
  return newline < 0 ? text.length : newline + 1;
}

export function safeLineTextBoundary(text: string, edge: number) {
  const before = text.charCodeAt(edge - 1);
  const after = text.charCodeAt(edge);
  if (before === 13 && after === 10) return edge - 1;
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) return edge - 1;
  return edge;
}

/** Bound serialized content too: control characters can be more expensive on the model wire. */
function boundedEnd(text: string, start: number, end: number, budget: ExecutionResultBudget) {
  const fits = (edge: number) =>
    estimateTextTokens(JSON.stringify(text.slice(start, edge)), budget.tokenEstimation) <= budget.tokens;
  // Probe progressively so a million-character line never has to be copied just to measure the prefix.
  let low = start;
  let span = 256;
  let high = Math.min(end, start + span);
  while (fits(safeLineTextBoundary(text, high))) {
    if (high === end) return safeLineTextBoundary(text, high);
    low = high;
    span *= 2;
    high = Math.min(end, start + span);
  }
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(safeLineTextBoundary(text, middle))) low = middle;
    else high = middle - 1;
  }
  return safeLineTextBoundary(text, low);
}

export function readResultLines(text: string, startLine: number, endLine: number, budget: ExecutionResultBudget) {
  const totalLines = countResultLines(text);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
      startLine < 0 || endLine < startLine || startLine >= totalLines) {
    return { status: "invalid_range" as const, totalLines };
  }
  let start = 0;
  for (let i = 0; i < startLine; i++) start = endOfLine(text, start);
  const last = Math.min(endLine, totalLines - 1);
  let end = start;
  for (let i = startLine; i <= last; i++) end = endOfLine(text, end);
  let cut = boundedEnd(text, start, end, budget);
  if (cut < end && cut > start) {
    const lastNewline = text.lastIndexOf("\n", cut - 1);
    if (lastNewline >= start) cut = lastNewline + 1;
  }
  if (cut <= start) return { status: "unavailable" as const };
  const excerpt = text.slice(start, cut);
  return { status: "read" as const, startLine, endLine: startLine + countResultLines(excerpt) - 1,
    totalLines, text: excerpt, truncated: cut < end };
}

export type ResultLineMatch = Readonly<{ line: number; text: string; truncated: boolean }>;
export type LocatedLineMatch = ResultLineMatch & Readonly<{ start: number; lineStart: number; contentEnd: number }>;

/** Keep one iterator per line so a dense line cannot monopolize the search queue. */
export function* findResultLines(text: string, query: string, budget: ExecutionResultBudget) {
  let lineStart = 0;
  let line = 0;
  while (lineStart < text.length) {
    const hit = text.indexOf(query, lineStart);
    if (hit < 0) return;
    let end = endOfLine(text, lineStart);
    while (end <= hit) {
      line++;
      lineStart = end;
      end = endOfLine(text, lineStart);
    }
    let contentEnd = end;
    if (text.charCodeAt(end - 1) === 10) {
      contentEnd--;
      if (text.charCodeAt(contentEnd - 1) === 13) contentEnd--;
    }
    yield matchingFragments(text, query, budget, hit, line, lineStart, contentEnd);
    line++;
    lineStart = end;
  }
}

/** Reserve both ends before offering the interior of a long line. */
function* matchingFragments(
  text: string, query: string, budget: ExecutionResultBudget, hit: number,
  line: number, lineStart: number, contentEnd: number,
): Generator<LocatedLineMatch> {
  const characters = Math.max(MATCH_CONTEXT_CHARACTERS, query.length);
  const margin = Math.floor((characters - query.length) / 2);
  function excerpt(at: number, left: number, right = contentEnd): LocatedLineMatch {
    const centered = Math.min(at - margin, right - characters);
    let start = safeLineTextBoundary(text, Math.max(Math.min(at, left), centered));
    let cut = boundedEnd(text, start, Math.min(right, start + characters), budget);
    if (cut < at + query.length) {
      start = at;
      cut = boundedEnd(text, start, Math.min(contentEnd, start + characters), budget);
    }
    // Start the next excerpt at a nearby literal instead of splitting its context across rows.
    if (cut < right) {
      const trailing = text.lastIndexOf(query, cut - 1);
      if (trailing >= at + query.length && cut - trailing <= characters - margin) cut = trailing;
    }
    return { line, text: text.slice(start, cut), truncated: start > lineStart || cut < contentEnd, start, lineStart, contentEnd };
  }
  const first = excerpt(hit, lineStart);
  yield first;
  let through = first.start + first.text.length;
  if (through >= contentEnd || through < hit + query.length) return;
  const last = text.lastIndexOf(query, contentEnd - query.length);
  if (last + query.length <= through) return;

  const tailStart = Math.max(through, Math.min(last - margin, contentEnd - characters));
  // Keep a nearby earlier match with its own context, even at the left edge of the tail.
  const preceding = text.lastIndexOf(query, tailStart - 1);
  const split = preceding >= through && tailStart - preceding <= characters - margin
    ? text.indexOf(query, tailStart) : through;
  const tail = excerpt(last, split);
  yield tail;
  // A literal may straddle the end of an excerpt.
  while (through - query.length + 1 < tail.start) {
    const next = text.indexOf(query, through - query.length + 1);
    if (next < 0 || next >= tail.start) break;
    const middle = excerpt(next, through, tail.start);
    yield middle;
    const edge = middle.start + middle.text.length;
    if (edge <= through) break;
    through = edge;
  }
}

/** Adjacent lines are optional hints. Never copy an unbounded line to produce one. */
export function neighboringLine(text: string, hit: LocatedLineMatch, side: "before" | "after") {
  const limit = 48;
  if (side === "before") {
    if (!hit.lineStart) return "";
    let end = hit.lineStart - 1;
    if (text[end - 1] === "\r") end--;
    const start = text.lastIndexOf("\n", end - 1) + 1;
    return end - start <= limit ? text.slice(start, end) : "…" + text.slice(safeLineTextBoundary(text, end - limit), end);
  }
  const start = endOfLine(text, hit.contentEnd);
  const end = endOfLine(text, start);
  return end - start <= limit + 2 ? text.slice(start, end).replace(/\r?\n$/u, "")
    : text.slice(start, safeLineTextBoundary(text, start + limit)) + "…";
}
