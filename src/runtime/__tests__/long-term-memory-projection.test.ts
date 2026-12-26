import { describe, expect, test } from "vitest";

import type { LongTermMemoryRecord } from "../long-term-memory/contracts.js";
import { optionalExpandedMemory, projectLongTermMemoryMessage } from "../long-term-memory/projection.js";

describe("long-term memory projection", () => {
  test("budgets the serialized envelope and escaped memory content", () => {
    const message = projectLongTermMemoryMessage([
      createRecord("kept", "A bounded memory."),
      createRecord("escaped", '"\\\n'.repeat(1_000)),
    ]);

    expect(message).toBeDefined();
    expect(message!.content.length).toBeLessThanOrEqual(6_000);
    expect(JSON.parse(message!.content)).toMatchObject({
      memories: [{ content: "A bounded memory.", tags: ["preference"] }],
    });
  });

  test("keeps a complete top match alone when JSON escaping exceeds the shared budget", () => {
    const top = createRecord("escaped", '"\\\n'.repeat(1_000));
    const message = projectLongTermMemoryMessage([
      top,
      createRecord("lower", "Lower ranked memory."),
    ]);

    expect(message!.content.length).toBeGreaterThan(6_000);
    expect(JSON.parse(message!.content).memories).toEqual([
      { content: top.content, tags: top.tags },
    ]);
  });

  test("removes only the expanded passive reference and keeps any authoring source bound", () => {
    const top = createRecord("escaped", "\\".repeat(4_000));
    const passive = projectLongTermMemoryMessage([top])!;
    const copy = { ...passive };
    const messages = [passive, copy, { role: "user" as const, content: "Current request" }];
    const projected = optionalExpandedMemory(passive)!(messages);
    expect(projected).toHaveLength(2);
    expect(projected[0]).toBe(copy);
    expect(projected[1]).toBe(messages[2]);
    const previous = (input: typeof projected) => input.filter(item => item !== copy);
    const authoring = { displayEntries: [{
      kind: "memory", mutable: true, certainty: "observed", ref: "f1", contentAndTagsFrom: "memories[0]",
    }] } as const;
    expect(optionalExpandedMemory(passive, authoring, previous)).toBe(previous);
    expect(optionalExpandedMemory(passive, undefined, previous)!(messages)).toEqual([messages[2]]);
  });

  test.each([
    createRecord("oversized", "x".repeat(6_001)),
    { ...createRecord("metadata", "Top"), tags: ["x".repeat(6_001)] },
  ])("skips a legacy record with excessive $id and projects later bounded records", (record) => {
    const message = projectLongTermMemoryMessage([
      record,
      createRecord("kept", "A later bounded memory."),
    ]);

    expect(message).toBeDefined();
    expect(JSON.parse(message!.content)).toMatchObject({
      memories: [{ content: "A later bounded memory.", tags: ["preference"] }],
    });
  });
});

function createRecord(id: string, content: string): LongTermMemoryRecord {
  return Object.freeze({
    id,
    content,
    tags: Object.freeze(["preference"]),
    provenance: Object.freeze({
      kind: "manual" as const,
      source: "management_api" as const,
    }),
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
  });
}
