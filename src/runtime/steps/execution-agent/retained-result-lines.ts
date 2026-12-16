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

/** One literal hit per matching line. Keep even a match deep inside a single very long line reachable. */
export function* findResultLines(text: string, query: string, budget: ExecutionResultBudget): Generator<LocatedLineMatch> {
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
    const characters = Math.max(MATCH_CONTEXT_CHARACTERS, query.length);
    const margin = Math.floor((characters - query.length) / 2);
    let start = safeLineTextBoundary(text, Math.max(lineStart, Math.min(hit - margin, contentEnd - characters)));
    let cut = boundedEnd(text, start, Math.min(contentEnd, start + characters), budget);
    if (cut < hit + query.length) {
      start = hit;
      cut = boundedEnd(text, start, Math.min(contentEnd, start + characters), budget);
    }
    yield { line, text: text.slice(start, cut), truncated: start > lineStart || cut < contentEnd, start, lineStart, contentEnd };
    line++;
    lineStart = end;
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
