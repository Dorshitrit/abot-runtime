import { expect, test } from "vitest";
import { shareVisibleEvidence, type EvidenceCopy } from "../context/super-evidence-sharing.js";

const text = "original observation\n".repeat(24);
function fixture(): EvidenceCopy[] {
  const scope = {};
  return [0, 1, 2].map(index => ({
    scope, index, row: { outcome: "succeeded", content: text },
    field: "content", reference: "contentReference",
    address: { resultRef: "result-" + index, executionId: "execution-1" },
  }));
}

test("all copies point directly to the final complete body, including ties in a single message", () => {
  const [first, second, last] = fixture();
  const copies = [first!, second!, { ...last!, index: second!.index }];
  const changed = new Set<number>();
  shareVisibleEvidence(copies, changed);
  expect(changed).toEqual(new Set([0, 1]));
  for (const copy of copies.slice(0, 2))
    expect(copy.row).toEqual({ outcome: "succeeded", contentReference: last!.address });
  expect(last!.row).toEqual({ outcome: "succeeded", content: text });
  // An already shortened group cannot be repointed in a later pass.
  const again = new Set<number>();
  shareVisibleEvidence(copies.reverse(), again);
  expect(again.size).toBe(0);
});

test("a direct report can keep the bound receipt even when a dependency is shown after it", () => {
  const [receipt, report, relay] = fixture();
  const kept: EvidenceCopy = { ...receipt!, preferred: true, field: "summary", row: { summary: text },
    reference: "summaryReference", address: { executionId: "execution-1", field: "results[].summary" } };
  const changed = new Set<number>();
  shareVisibleEvidence([kept, report!, relay!], changed);
  expect(changed).toEqual(new Set([1, 2]));
  expect(kept.row).toEqual({ summary: text });
  for (const copy of [report!, relay!])
    expect(copy.row).toEqual({ outcome: "succeeded", contentReference: kept.address });
});

test.each(["scope", "whitespace", "address", "missing", "prior reference", "multiple owners", "cost"])(
  "does not remove any copy when the group fails the %s check", reason => {
    const copies = fixture();
    const first = copies[0]!;
    if (reason === "scope") copies[0] = { ...first, scope: {} };
    if (reason === "whitespace") first.row.content = text.trimEnd();
    if (reason === "address") copies[0] = { ...first, address: { ...copies[2]!.address } };
    if (reason === "missing") delete first.row.content;
    if (reason === "prior reference") first.row.contentReference = copies[2]!.address;
    if (reason === "multiple owners") {
      copies[0] = { ...first, preferred: true };
      copies[1] = { ...copies[1]!, preferred: true };
    }
    if (reason === "cost") for (const copy of copies) copy.row.content = "ok";
    const before = structuredClone(copies);
    const changed = new Set<number>();
    shareVisibleEvidence(copies, changed);
    expect(changed.size).toBe(0);
    expect(copies).toEqual(before);
  },
);
