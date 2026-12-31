import { expect, test } from "vitest";
import { StreamReasoningRepetition } from "../model/stream-reasoning-repetition.js";

function distinct(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, index) => prefix + index);
}

function windows(repeats: number[]): string {
  const words = distinct(4, "seed");
  for (const [index, count] of repeats.entries()) {
    // The first five identical words form a new sequence. Each extra word repeats it.
    words.push(...Array(count + 5).fill("repeat_" + index), ...distinct(95 - count, "unique_" + index + "_"));
  }
  return words.join(" ") + " ";
}

test("all five windows need 40 repeats, regardless of the aggregate repetition rate", () => {
  expect(new StreamReasoningRepetition().accept(windows([40, 40, 40, 40, 40]))).toBe(504);
  for (let i = 0; i < 5; i++) {
    const counts = [90, 90, 90, 90, 90];
    counts[i] = 39;
    expect(new StreamReasoningRepetition().accept(windows(counts))).toBeUndefined();
  }
});

test("a partial word and four full windows do not suffice", () => {
  const detector = new StreamReasoningRepetition();
  expect(detector.accept("word ".repeat(404))).toBeUndefined();
  expect(detector.accept("word ".repeat(99) + "wo")).toBeUndefined();
  expect(detector.accept("rd")).toBeUndefined();
  expect(detector.accept(".")).toBe(504);
});

test("windows slide one sequence at a time after long novel reasoning", () => {
  const detector = new StreamReasoningRepetition();
  expect(detector.accept(distinct(1237, "term").join(" ") + " ")).toBeUndefined();
  expect(detector.accept("cycle ".repeat(444))).toBeUndefined();
  expect(detector.accept("cycle ")).toBe(1237 + 445);
});

test("repeats need not be adjacent or confined to the most recent 500 sequences", () => {
  const detector = new StreamReasoningRepetition();
  const earlier = distinct(720, "term").join(" ") + " ";
  expect(detector.accept(earlier)).toBeUndefined();
  expect(detector.accept(earlier.toUpperCase())).toBe(720 + 4 + 440);
});

test("case, punctuation, split Unicode words and even split surrogate pairs preserve the count", () => {
  const text = "Ab_23,שלום 𐐀字...aB_23 שלום 𐐨字\n".repeat(84);
  const detector = new StreamReasoningRepetition();
  const positions = text.split("").map(char => detector.accept(char)).filter(position => position !== undefined);
  expect(positions).toEqual([504]);
  expect(new StreamReasoningRepetition().accept(text)).toBe(504);
});

test("long identifiers with identical prefixes never become false repeats", () => {
  const detector = new StreamReasoningRepetition();
  expect(detector.accept(distinct(650, "a".repeat(300)).join(" ") + " ")).toBeUndefined();
  expect(detector.accept("cycle ".repeat(445))).toBe(650 + 445);
});
