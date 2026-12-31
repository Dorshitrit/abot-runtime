import { expect, test, vi } from "vitest";
import { StreamReasoningRepetition } from "../model/stream-reasoning-repetition.js";

const item = '{"key":0}';

function detect(text: string, size = text.length): number | undefined {
  const detector = new StreamReasoningRepetition();
  for (let i = 0; i < text.length; i += size) {
    const position = detector.accept(text.slice(i, i + size));
    if (position !== undefined) return position;
  }
  return undefined;
}

test("the eighth closing brace triggers, counting its final numeric word", () => {
  const detector = new StreamReasoningRepetition();
  expect(detector.accept(item.repeat(7))).toBeUndefined();
  expect(detector.accept('{"key":912')).toBeUndefined();
  expect(detector.accept("} trailing words")).toBe(16);
});

function wrapped(index: number, variant = index % 4): string {
  return JSON.stringify({ entry: { ["field" + variant]: index } });
}

test("recurring variants under one wrapper need sixteen completed, touching objects", () => {
  const text = Array.from({ length: 16 }, (_, i) => wrapped(i)).join("");
  for (const size of [1, 2, 17, text.length]) {
    expect(detect(text.slice(0, -1), size)).toBeUndefined();
    expect(detect(text, size)).toBe(48);
  }
});

test("the wrapper window slides until eight shapes repeat within its last sixteen objects", () => {
  const detector = new StreamReasoningRepetition();
  const novel = Array.from({ length: 32 }, (_, i) => wrapped(i, i)).join("");
  expect(detector.accept(novel)).toBeUndefined();
  // Nine distinct shapes with seven repeats. The next object evicts field23 and repeats field31.
  expect(detector.accept(Array.from({ length: 7 }, (_, i) => wrapped(i, 24 + i)).join(""))).toBeUndefined();
  expect(detector.accept(wrapped(7, 31))).toBe(120);
});

test("changes of wrapper, delimiters, malformed and rejected objects break mixed runs", () => {
  const part = Array.from({ length: 15 }, (_, i) => wrapped(i)).join("");
  const large = JSON.stringify({ entry: { field: "z".repeat(16_384) } });
  const deep = '{"entry":' + "[".repeat(64) + "1" + "]".repeat(64) + "}";
  for (const gap of [" ", "\n", ",", " then ", '{"entry":}', '{"other":{"field":1}}',
    '{"entry":{},"other":1}', '{"entry":null}', '{"entry":[]}', large, deep]) {
    const detector = new StreamReasoningRepetition();
    expect(detector.accept(part + gap + part)).toBeUndefined();
    expect(detector.accept(wrapped(15))).toBeDefined();
  }
});

test("mixed records in arrays, quoted examples and other top-level types stay independent", () => {
  const rows = Array.from({ length: 24 }, (_, i) => wrapped(i));
  expect(detect("[" + rows.join(",") + "]", 1)).toBeUndefined();
  expect(detect(JSON.stringify(rows.join("")), 1)).toBeUndefined();
  expect(detect(rows.join("\n"), 1)).toBeUndefined();
  expect(detect('{"a":1}{"a":true}'.repeat(12))).toBeUndefined();
  expect(detect('{"a":[1]}{"a":[true]}'.repeat(12))).toBeUndefined();
  expect(detect('{"a":{"v":1}}{"b":{"v":1}}'.repeat(12))).toBeUndefined();
});

test("fields can reorder and values can change across arbitrary splits, quotes and escapes", () => {
  const text = Array.from({ length: 8 }, (_, index) => {
    const data = [{ name: '𐐀שלום' + index + ' }{ "\\', active: index % 3 === 0 }, null, index];
    return JSON.stringify(index % 2 ? { id: index, data } : { data, id: index }, null, index % 2);
  }).join("");
  const words = text.match(/[\p{L}\p{N}_]+/gu)!.length;
  for (const size of [1, 2, 23, text.length]) expect(detect(text, size)).toBe(words);
});

test.each([" ", "\n", ",", " then ", "{bad}", '{"key":}', '{"key":false}', '{"other":0}'])(
  "a separator, invalid object or shape change breaks the run (%j)",
  interruption => {
    const detector = new StreamReasoningRepetition();
    expect(detector.accept(item.repeat(7) + interruption + item.repeat(7))).toBeUndefined();
    expect(detector.accept(item)).toBeDefined();
  },
);

test("ordinary arrays, delimited records and quoted examples never count as adjacent objects", () => {
  const list = Array(12).fill({ key: 0 });
  expect(detect(JSON.stringify(list), 1)).toBeUndefined();
  expect(detect(list.map(entry => JSON.stringify(entry)).join("\n"))).toBeUndefined();
  expect(detect(JSON.stringify({ note: item.repeat(8) }), 1)).toBeUndefined();
  expect(detect(JSON.stringify(item.repeat(8)), 1)).toBeUndefined();
});

test.each([
  '{"values":[null,{"x":"1"}]}',
  '{"values":[null,{"y":1}]}',
  '{"values":[{},{"x":1}]}',
  '{"values":[{"x":1},null]}',
  '{"values":[null,{"x":1},null]}',
  '{"values":{"0":null,"1":{"x":1}}}',
])("nested names, types, positions and array lengths are significant (%s)", different => {
  const original = '{"values":[null,{"x":1}]}';
  expect(detect(original.repeat(7) + different + original.repeat(7))).toBeUndefined();
});

test("a stray brace or quoted example cannot hide the next real sequence", () => {
  for (const prefix of ["{ prose ", "{{", '{"key":"broken\n', JSON.stringify(item.repeat(8))]) {
    const detector = new StreamReasoningRepetition();
    expect(detector.accept(prefix + item.repeat(7))).toBeUndefined();
    expect(detector.accept(item)).toBeDefined();
  }
});

test("empty objects count even at word zero, except inside a quoted string", () => {
  expect(detect(JSON.stringify("{}".repeat(8)), 1)).toBeUndefined();
  expect(detect("{}".repeat(8), 1)).toBe(0);
});

test("limits discard whole objects and let a later run start cleanly", () => {
  const large = '{"key":"' + "z".repeat(16_384) + '"}';
  const deep = '{"key":' + "[".repeat(64) + "1" + "]".repeat(64) + "}";
  for (const rejected of [large, deep]) {
    const detector = new StreamReasoningRepetition();
    expect(detector.accept(rejected.repeat(8))).toBeUndefined();
    expect(detector.accept(item.repeat(7) + rejected + item.repeat(7))).toBeUndefined();
    expect(detector.accept(item)).toBeDefined();
  }
});

test("the first signal wins in the same chunk and JSON never interrupts the word windows", () => {
  const words = "word ".repeat(504);
  expect(detect(words + item.repeat(8))).toBe(504);
  expect(detect(item.repeat(8) + words)).toBe(16);
  expect(detect("word ".repeat(300) + item + "word ".repeat(300))).toBe(504);
});

test("only complete words signal activity, including inside JSON", () => {
  const progress = vi.fn();
  const detector = new StreamReasoningRepetition(progress);
  expect(detector.accept('{"ke')).toBeUndefined();
  expect(progress).not.toHaveBeenCalled();
  expect(detector.accept('y":')).toBeUndefined();
  expect(progress).toHaveBeenCalledOnce();
  expect(detector.accept("  [")).toBeUndefined();
  expect(progress).toHaveBeenCalledOnce();
});
