import { createSemanticCompactionSha256Fingerprint } from "./semantic-compaction/contracts.js";

const MAX_TEXT_BYTES = 65_536;
const MAX_LINES = 4_096;
const MAX_CHANGES = 64;

type SummaryChange = Readonly<{
  sourceStartLine: number;
  sourceLineCount: number;
  sourceText: string;
  summaryText: string;
}>;

/** Split after a complete line terminator and preserve it verbatim, including the final one. */
function contentLines(text: string): string[] {
  return text ? text.split(/(?<=\n)|(?<=\r)(?!\n)/u) : [];
}

/** A repeated line can match the current cursor, but cannot independently anchor a distant change. */
function uniqueSourcePositions(lines: readonly string[], start: number, end: number) {
  const positions = new Map<string, number>();
  for (let index = start; index < end; index++) {
    const line = lines[index]!;
    positions.set(line, positions.has(line) ? -1 : index);
  }
  return positions;
}

function orderedChanges(source: readonly string[], summary: readonly string[]): SummaryChange[] | undefined {
  let start = 0;
  while (start < source.length && start < summary.length && source[start] === summary[start]) start++;
  let sourceEnd = source.length;
  let summaryEnd = summary.length;
  while (sourceEnd > start && summaryEnd > start && source[sourceEnd - 1] === summary[summaryEnd - 1]) {
    sourceEnd--;
    summaryEnd--;
  }
  const positions = uniqueSourcePositions(source, start, sourceEnd);
  const changes: SummaryChange[] = [];
  let sourceCursor = start;
  let summaryCursor = start;
  function addChange(sourceStop: number, summaryStop: number) {
    if (sourceCursor === sourceStop && summaryCursor === summaryStop) return;
    changes.push({
      sourceStartLine: sourceCursor + 1,
      sourceLineCount: sourceStop - sourceCursor,
      sourceText: source.slice(sourceCursor, sourceStop).join(""),
      summaryText: summary.slice(summaryCursor, summaryStop).join(""),
    });
  }
  for (let index = start; index < summaryEnd; index++) {
    const line = summary[index]!;
    const anchor = sourceCursor < sourceEnd && source[sourceCursor] === line ? sourceCursor : positions.get(line);
    if (anchor === undefined || anchor < sourceCursor) continue;
    addChange(anchor, index);
    if (changes.length > MAX_CHANGES) return undefined;
    sourceCursor = anchor + 1;
    summaryCursor = index + 1;
  }
  addChange(sourceEnd, summaryEnd);
  return changes.length <= MAX_CHANGES ? changes : undefined;
}

/** Positions refer to original source lines, one-based. Zero removed lines denotes insertion before that position. */
function rebuildSummary(source: readonly string[], changes: readonly SummaryChange[]): string | undefined {
  const result: string[] = [];
  let cursor = 0;
  for (const change of changes) {
    const start = change.sourceStartLine - 1;
    const end = start + change.sourceLineCount;
    if (start < cursor || end > source.length || source.slice(start, end).join("") !== change.sourceText) return undefined;
    result.push(source.slice(cursor, start).join(""), change.summaryText);
    cursor = end;
  }
  result.push(source.slice(cursor).join(""));
  return result.join("");
}

/** The caller must already have verified ownership and availability of this exact registered output. */
export function projectSourceBoundSummaryDelta(registeredOutput: string, summary: string): string | undefined {
  if (registeredOutput.length > MAX_TEXT_BYTES || summary.length > MAX_TEXT_BYTES || registeredOutput === summary) return undefined;
  const summaryBytes = Buffer.byteLength(summary);
  if (summaryBytes > MAX_TEXT_BYTES || Buffer.byteLength(registeredOutput) > MAX_TEXT_BYTES) return undefined;
  // UTF-8 encoding cannot distinguish an unpaired surrogate from a literal replacement character.
  if (/[\uD800-\uDFFF]/u.test(registeredOutput) || /[\uD800-\uDFFF]/u.test(summary)) return undefined;
  const source = contentLines(registeredOutput);
  const target = contentLines(summary);
  if (source.length > MAX_LINES || target.length > MAX_LINES) return undefined;
  const changes = orderedChanges(source, target);
  if (!changes?.length || rebuildSummary(source, changes) !== summary) return undefined;
  const encoded = JSON.stringify({
    kind: "verified_tool_output_summary_delta_v1",
    basis: "registered_output_of_this_execution",
    sourceSha256: createSemanticCompactionSha256Fingerprint(registeredOutput),
    changes,
  });
  // The summary is serialized as a string inside the consuming receipt.
  if (Buffer.byteLength(encoded) >= summaryBytes) return undefined;
  return Buffer.byteLength(JSON.stringify(encoded)) < Buffer.byteLength(JSON.stringify(summary)) ? encoded : undefined;
}
