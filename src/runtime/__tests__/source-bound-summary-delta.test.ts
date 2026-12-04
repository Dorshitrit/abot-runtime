import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { projectSourceBoundSummaryDelta } from "../context/source-bound-summary-delta.js";

const lines = Array.from({ length: 80 }, (_, index) => `metric ${index}: stable observation 🙂\r\n`);
const source = lines.join("");

type Change = { sourceStartLine: number; sourceLineCount: number; sourceText: string; summaryText: string };

function verify(sourceText: string, summaryText: string): Change[] {
  const encoded = projectSourceBoundSummaryDelta(sourceText, summaryText);
  expect(encoded).toBeTypeOf("string");
  const delta = JSON.parse(encoded!);
  expect(delta.sourceSha256).toBe(`sha256:${createHash("sha256").update(sourceText).digest("hex")}`);
  expect(Buffer.byteLength(JSON.stringify(encoded))).toBeLessThan(Buffer.byteLength(JSON.stringify(summaryText)));
  const original = sourceText.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
  // Apply from the end so each splice still uses the original source line positions.
  let nextBoundary = original.length + 1;
  for (const change of [...delta.changes].reverse() as Change[]) {
    expect(change.sourceStartLine + change.sourceLineCount).toBeLessThanOrEqual(nextBoundary);
    nextBoundary = change.sourceStartLine;
    const at = change.sourceStartLine - 1;
    expect(original.slice(at, at + change.sourceLineCount).join("")).toBe(change.sourceText);
    original.splice(at, change.sourceLineCount, change.summaryText);
  }
  expect(original.join("")).toBe(summaryText);
  return delta.changes;
}

test("keeps old and new values visible for distant edits framed by unchanged verified lines", () => {
  const base = [...lines];
  base[5] = "approved = false\r\n";
  base[60] = "threshold = 17\r\n";
  const target = [...base];
  target[5] = "approved = true\r\n";
  target[60] = "threshold = 18\r\n";
  expect(verify(base.join(""), target.join(""))).toEqual([5, 60].map(index => ({
    sourceStartLine: index + 1, sourceLineCount: 1, sourceText: base[index], summaryText: target[index],
  })));
});

test("retains deletion, insertion before the first line, and an unterminated insertion at EOF", () => {
  const target = ["אזהרה\n", ...lines.slice(0, 34), ...lines.slice(35), "final\rnote"].join("");
  expect(verify(source, target)).toEqual([
    { sourceStartLine: 1, sourceLineCount: 0, sourceText: "", summaryText: "אזהרה\n" },
    { sourceStartLine: 35, sourceLineCount: 1, sourceText: lines[34], summaryText: "" },
    { sourceStartLine: 81, sourceLineCount: 0, sourceText: "", summaryText: "final\rnote" },
  ]);
});

test("preserves repeated and reordered lines, indentation and line ending differences exactly", () => {
  const base = [...lines];
  base[31] = base[29]!;
  const target = [...base];
  target.splice(30, 2, base[31]!, base[30]!);
  target[4] = "   " + base[4];
  target[55] = base[55]!.replace("\r\n", "\r");
  target[79] = base[79]!.trimEnd();
  verify(base.join(""), target.join(""));
});

test("declines unchanged inputs, unhelpful representations, and excessive bytes, lines or change counts", () => {
  expect(projectSourceBoundSummaryDelta(source, source)).toBeUndefined();
  expect(projectSourceBoundSummaryDelta(source, "This is an independent summary.")).toBeUndefined();
  expect(projectSourceBoundSummaryDelta(source, "")).toBeUndefined();
  expect(projectSourceBoundSummaryDelta(source + "\uD800", source + "\uFFFD")).toBeUndefined();
  const long = "🙂".repeat(20_000);
  expect(projectSourceBoundSummaryDelta(long + "\n", long + "!")).toBeUndefined();
  const manyLines = "x\n".repeat(5_000);
  expect(projectSourceBoundSummaryDelta(manyLines, manyLines + "y")).toBeUndefined();
  const rows = Array.from({ length: 160 }, (_, index) => `observation ${index} starts here and has stable text\n`);
  const alternating = rows.map((row, index) => index % 2 ? row : "!\n");
  expect(projectSourceBoundSummaryDelta(rows.join(""), alternating.join(""))).toBeUndefined();
});
