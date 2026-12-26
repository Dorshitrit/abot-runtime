import { describe, expect, test } from "vitest";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import type { ExecutionAgentDecisionContractOptions } from "../steps/execution-agent/contracts.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { createExecutionAgentDecisionFormat } from "../steps/execution-agent/format.js";
import { projectStableExecutionDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";

const read = { action: "read_result_lines", resultRef: "opaque-source", field: "stderr", startLine: 0, endLine: 120 };
const search = { action: "search_result_text", query: " error.* " };
const workPlan = { sources: [{ sourceResultRef: "plan-1", itemIds: ["item-1"] }] };

describe.each(["standard", "stable"] as const)("saved-result selection on the %s wire", (wire) => {
  function validate(decision: object, allowResultRange = true) {
    const contract: ExecutionAgentDecisionContractOptions = { allowResultRange, workPlan, allowUserInteraction: true };
    const format = wire === "standard"
      ? createExecutionAgentDecisionFormat(contract)
      : projectStableExecutionDecisionFormat(contract, []);
    const text = JSON.stringify({ decision });
    const parsed = wire === "standard"
      ? parseExecutionAgentDecisionOutput(text, contract)
      : parseStableExecutionAgentDecisionOutput(text, contract, format);
    return { schemaAccepts: !validateJsonSchemaValue(format.schema, { decision }), parsed };
  }

  test.each([read, search])("offers $action only with retained evidence", (decision) => {
    expect(validate(decision, false)).toMatchObject({ schemaAccepts: false, parsed: { ok: false } });
  });

  test.each([
    read,
    { ...read, field: "stdout", startLine: 1, endLine: 1 },
    { ...read, field: "content", resultRef: "ref-from-search", endLine: 123_456 },
    { ...read, field: "change", resultRef: "ref-from-search", endLine: 1 },
    search,
    { ...search, query: "🙂".repeat(256) },
    { ...search, query: [" name ", "name", "🙂".repeat(256), "[.*]"] },
    { ...search, query: ["a", "b", "c", "d", "e"] },
    { ...search, query: Array.from({ length: 10 }, (_, i) => `term-${i}`) },
  ])("returns the literal query or inclusive line selection verbatim %#", (decision) => {
    expect(validate(decision)).toEqual({ schemaAccepts: true, parsed: { ok: true, decision } });
  });

  test.each([
    { ...read, resultRef: "" },
    { ...read, resultRef: "x".repeat(129) },
    { ...read, field: "data" },
    { ...read, startLine: -1 },
    { ...read, startLine: "0" },
    { ...read, endLine: 0.5 },
    { ...read, endLine: Number.MAX_SAFE_INTEGER + 1 },
    { ...read, endLine: undefined },
    { ...read, offset: 0 },
    { ...read, interaction: null, startLine: -1 },
    { ...search, query: "" },
    { ...search, query: "x".repeat(257) },
    { ...search, field: "stderr" },
    { ...search, query: 123 },
    { ...search, query: [] },
    { ...search, query: ["ok", ""] },
    { ...search, query: ["ok", 1] },
    { ...search, query: ["ok", "x".repeat(257)] },
    { ...search, cursor: "old-ref" },
    { ...search, workPlan: { mode: "adopt", sourceResultRef: "plan-1", itemUpdates: [] } },
    { action: "read_result_range", resultRef: "opaque-source", field: "stderr", offset: -1 },
    { action: "list_result_ranges", cursor: "older-page" },
  ])("rejects obsolete actions, malformed requests and unrelated action fields %#", (decision) => {
    expect(validate(decision)).toMatchObject({ schemaAccepts: false, parsed: { ok: false } });
  });

  test("rejects an oversized search at runtime without suggesting a target count", () => {
    const result = validate({ ...search, query: Array.from({ length: 11 }, (_, i) => `term-${i}`) });
    expect(result).toMatchObject({ schemaAccepts: true, parsed: { ok: false,
      issues: [{ code: "execution_result_query_invalid", path: "decision.query" }] } });
    expect(JSON.stringify(result.parsed)).not.toMatch(/\b(?:4|four|10|ten)\b/i);
  });

  test.each([read, search])("keeps $action unchanged without publishing an unsolicited progress update", decision => {
    for (const interaction of [null, "", {}, [], { kind: "message", text: "Reading the source." }]) {
      const input = { ...decision, interaction };
      expect(validate(input)).toEqual({ schemaAccepts: false, parsed: { ok: true, decision } });
      expect(validate(input, false).parsed.ok).toBe(false);
    }
  });

  test.each([
    { ...read, startLine: 5, endLine: 4 },
    { ...search, query: "first\r\nsecond" },
    { ...search, query: ["ok", "not\none line"] },
  ])("rejects invalid line selections and multiline queries at runtime %#", (decision) => {
    expect(validate(decision).parsed).toMatchObject({ ok: false });
  });
});
