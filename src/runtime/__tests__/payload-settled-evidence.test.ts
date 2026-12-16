import { expect, test } from "vitest";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import type { CapabilityJsonObject } from "../orchestration/capability-adapters/result.js";
import type { WorkerSettledCapabilityResult } from "../orchestration/worker-capabilities/contracts.js";
import { projectPayloadSettledEvidence } from "../request/payload-settled-evidence.js";

function result(
  content: string | undefined,
  payload: CapabilityJsonObject,
  executionId = "capability-execution-1",
): WorkerSettledCapabilityResult {
  return Object.freeze({
    executionId,
    callId: "call-1",
    invocationAttempt: 1,
    capabilityId: "example.observe",
    declaredEffect: "observation" as const,
    outcome: "succeeded" as const,
    observedEffect: "observation" as const,
    ...(content === undefined ? {} : { assessment: { content } }),
    adapterResult: Object.freeze({
      kind: "generic_capability_result_v1" as const,
      authority: "capability_adapter" as const,
      status: "executed" as const,
      ok: true,
      payload,
    }),
  });
}

function registeredResult(summary: string | undefined, output: string): WorkerSettledCapabilityResult {
  return Object.freeze({
    ...result(undefined, {}),
    adapterResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "example", content: output, ...(summary ? { summary } : {}), producedNewInformation: true },
    } as const,
  });
}

test("a preview represented by the change leaves independent runtime evidence intact", () => {
  const preview = "exact preview";
  const snapshot = "body: " + preview + " more";
  const row = registeredResult("Done", "1 change");
  const adapter = row.adapterResult;
  if (adapter.kind !== "registered_tool_execution_result_v1") throw new Error("expected registered receipt");
  const data = { eventMeta: { outputPreview: preview, outputPreviewTruncated: true } };
  const original = {
    ...row, assessment: { content: preview },
    adapterResult: { ...adapter, result: { ...adapter.result, change: { content: snapshot }, data } },
  };
  const content = JSON.stringify(original);
  const projection = projectPayloadSettledEvidence([original]);
  expect(projection.results[0]).toHaveProperty("assessment", { content: preview });
  expect(projection.results[0]).toHaveProperty("adapterResult.result.change.content", snapshot);
  expect(projection.results[0]).toHaveProperty("adapterResult.result.data", {
    eventMeta: { outputPreviewTruncated: true },
  });
  expect(projection.resultSourceOverrides[0]).toMatchObject({ content, sourceFingerprint: hash(content) });
  expect(JSON.stringify(original)).toBe(content);
});

test("a registered body reaches the writer once without a synthesized summary or a source override", () => {
  const output = "Observed text.\r\n";
  const original = registeredResult(undefined, output);
  const projection = projectPayloadSettledEvidence([original]);
  expect(projection.results[0]).toBe(original);
  expect(JSON.stringify(projection.results).split("Observed text.")).toHaveLength(2);
  expect(projection.results[0]).not.toHaveProperty("summary");
  expect(projection.results[0]).not.toHaveProperty("assessment");
  expect(projection.results[0]).not.toHaveProperty("adapterResult.result.summary");
  expect(projection.resultSourceOverrides).toEqual([]);
});

test.each([
  ["text", "text "],
  [" text", "text"],
])("keeps a summary that differs from its registered output by one space (%j, %j)", (summary, output) => {
  const original = registeredResult(summary, output);
  const projection = projectPayloadSettledEvidence([original]);
  expect(projection.results).toEqual([original]);
  expect(projection.resultSourceOverrides).toEqual([]);
});

test("a registered summary stays intact even if the writer links the body to a target", () => {
  const summary = "Line with Unicode 🌿\r\n".repeat(100) + "end";
  const original = registeredResult(summary, summary + "\r\n");
  const bytes = JSON.stringify(original);
  const projected = projectPayloadSettledEvidence([original], receipt => {
    if (!("adapterResult" in receipt) || receipt.adapterResult.kind !== "registered_tool_execution_result_v1")
      throw new Error("fixture_adapter");
    const adapter = receipt.adapterResult;
    const { content: _body, ...metadata } = adapter.result;
    return { ...receipt, adapterResult: { ...adapter, result: { ...metadata, contentRef: "target" } } };
  });
  expect(projected.results[0]).toHaveProperty("adapterResult.result.summary", summary);
  expect(projected.results[0]).toHaveProperty("adapterResult.result.contentRef", "target");
  expect(projected.resultSourceOverrides).toEqual([{
    sourceRef: `payload-result:${original.executionId}`, content: bytes, sourceFingerprint: hash(bytes),
  }]);
  expect(JSON.stringify(original)).toBe(bytes);
});

test.each(["inside", "inside plus external context"])("only suppresses a preview fully present in this payload's output (%s)", preview => {
  const result = registeredResult("Separate summary.", "Prefix inside suffix");
  const adapter = result.adapterResult;
  if (adapter.kind !== "registered_tool_execution_result_v1") throw new Error("fixture_adapter");
  const original = { ...result, adapterResult: { ...adapter, result: {
    ...adapter.result, data: { eventMeta: { outputPreview: preview, other: true } },
  } } };
  const projection = projectPayloadSettledEvidence([original]);
  const shared = preview === "inside";
  expect(projection.results[0]).toHaveProperty("adapterResult.result.summary", "Separate summary.");
  expect(projection.results[0]).toHaveProperty("adapterResult.result.data.eventMeta",
    shared ? { other: true } : { outputPreview: preview, other: true });
  expect(projection.resultSourceOverrides.map(source => source.content)).toEqual(shared ? [JSON.stringify(original)] : []);
});

const exactPayloads: CapabilityJsonObject[] = [
  { nested: { arbitraryField: "EXACT_REFERENCE\nwith spacing  " } },
  { arbitraryArray: [null, 4, { body: "EXACT_REFERENCE\nwith spacing  " }] },
];

test.each(exactPayloads)("keeps a generic adapter payload as a single source without reinterpreting its keys", (payload) => {
  const original = result(undefined, payload);
  const projection = projectPayloadSettledEvidence([original]);
  expect(projection.results[0]).toBe(original);
  expect(JSON.stringify(projection.results).split("EXACT_REFERENCE")).toHaveLength(2);
  expect(projection.resultSourceOverrides).toEqual([]);
});

const distinctPayloads: CapabilityJsonObject[] = [
  { body: "prefix:EXACT_REFERENCE" },
  { body: "EXACT_REFERENCE:suffix" },
  { body: "EXACT_REFERENCE " },
  { body: "exact_reference" },
  { body: ["EXACT_", "REFERENCE"] },
  { body: { EXACT_REFERENCE: "another value" } },
];

test.each(distinctPayloads)("preserves independent assessment data alongside arbitrary adapter evidence", (payload) => {
  const original = result("EXACT_REFERENCE", payload);
  const projection = projectPayloadSettledEvidence([original]);
  expect(projection.results).toEqual([original]);
  expect(projection.resultSourceOverrides).toEqual([]);
});

test("never uses a different execution as the replacement evidence", () => {
  const first = result("FIRST_REFERENCE", { content: "OTHER" });
  const second = result(undefined, { content: "FIRST_REFERENCE" }, "capability-execution-2");
  const projection = projectPayloadSettledEvidence([first, second]);
  expect(projection.results).toEqual([first, second]);
  expect(projection.resultSourceOverrides).toEqual([]);
});

test("does not alter adapter-internal duplicates, summary, references or ordering", () => {
  const first = Object.freeze({
    ...result(undefined, { first: "SAME", second: "SAME" }),
    references: [{ kind: "tool_target" as const, target: "exact-target" }],
  });
  const second = result("DISTINCT", { body: "OTHER" }, "capability-execution-2");
  const projection = projectPayloadSettledEvidence([first, second]);
  expect(projection.results).toEqual([first, second]);
  expect(projection.results[0]).toHaveProperty("adapterResult", first.adapterResult);
  expect(projection.resultSourceOverrides).toEqual([]);
});

test.each([undefined, "UNCOMPACTED_SUPPLEMENT"])("creates no source override for already compacted receipts: %s", (content) => {
  const original = result(content, { content: "EXACT_REFERENCE" });
  const { adapterResult: _adapter, ...receipt } = original;
  const compacted = Object.freeze({ ...receipt,
    compactedSourceRef: "tool-result:capability-execution-1" });
  const projection = projectPayloadSettledEvidence([compacted]);
  expect(projection.results).toEqual([compacted]);
  expect(projection.resultSourceOverrides).toEqual([]);
});
