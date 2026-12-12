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

/** Find a nearby equal run after a small edit. All offsets address the original strings. */
function nextInlineAnchor(output: string, summary: string, from: number, to: number, outputEnd: number, summaryEnd: number) {
  const anchorSize = 8;
  const lookahead = 16;
  const target = summary.slice(to, Math.min(summaryEnd, to + lookahead + anchorSize));
  let best = { from: outputEnd, to: summaryEnd };
  let shortest = Infinity;
  for (let offset = 0; offset <= lookahead && from + offset + anchorSize <= outputEnd; offset++) {
    const match = target.indexOf(output.slice(from + offset, from + offset + anchorSize));
    if (match < 0 || offset + match >= shortest) continue;
    shortest = offset + match;
    best = { from: from + offset, to: to + match };
  }
  return best;
}

/** Encode small changes against the output presented in the same receipt. */
export function projectInlineOutputSummaryDelta(output: string, summary: string): string | undefined {
  const maxChanges = Math.ceil(Math.min(output.length, summary.length) / 8);
  if (Math.abs(output.length - summary.length) > maxChanges) return undefined;
  if (output === summary) return undefined;
  // Use whole code points for the model-facing literals; malformed strings stay verbatim.
  if (/[\uD800-\uDFFF]/u.test(output) || /[\uD800-\uDFFF]/u.test(summary)) return undefined;

  let from = 0;
  let to = 0;
  let outputEnd = output.length;
  let summaryEnd = summary.length;
  while (outputEnd && summaryEnd && output[outputEnd - 1] === summary[summaryEnd - 1]) {
    outputEnd--;
    summaryEnd--;
  }
  const changes = [];
  let changedUnits = 0;
  while (from < outputEnd || to < summaryEnd) {
    if (from < outputEnd && to < summaryEnd && output[from] === summary[to]) {
      from++;
      to++;
      continue;
    }
    const next = nextInlineAnchor(output, summary, from, to, outputEnd, summaryEnd);
    const remove = next.from - from;
    const insert = summary.slice(to, next.to);
    changedUnits += Math.max(remove, insert.length);
    if (changedUnits > maxChanges || changes.length >= MAX_CHANGES) return undefined;
    // Move an edit boundary outside a surrogate pair while retaining the source's UTF-16 offsets.
    const lead = from > 0 && /[\uD800-\uDBFF]/u.test(output[from - 1]!) ? 1 : 0;
    const tail = /[\uDC00-\uDFFF]/u.test(output.charAt(next.from)) ? 1 : 0;
    changes.push({ atUtf16Offset: from - lead, removeUtf16Units: lead + remove + tail,
      insertText: summary.slice(to - lead, next.to + tail) });
    from = next.from + tail;
    to = next.to + tail;
  }
  const delta = JSON.stringify({ basis: "adapterResult.result.output", replacements: changes });
  return Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(summary)) ? delta : undefined;
}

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
