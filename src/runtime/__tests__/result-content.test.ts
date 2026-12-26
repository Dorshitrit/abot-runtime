import { expect, test } from "vitest";
import { buildRequestToolResultsMessage, projectCurrentRequestToolResults } from "../context/request-tool-results.js";
import { projectCanonicalRequestToolResult } from "../context/canonical-capability-result.js";
import { settleCapabilityExecutionRecord } from "../orchestration/role-calls/command-dispatch/capability-settlement.js";
import type { RoleCallLedgerHead } from "../orchestration/role-calls/contracts.js";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { projectCompactionSourceInput } from "../context/compaction-source-input.js";
import { projectPayloadSettledEvidence } from "../request/payload-settled-evidence.js";
import { projectResultSummary } from "../orchestration/capability-adapters/result-content.js";
import { normalizeCapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { projectToolExecutionResult } from "../../capabilities/tool-result-normalization.js";
import { failureResult, successResult, type ResultContent } from "../../plugin-sdk/index.js";
import { ROLE_CALL_RESULT_MAX_LENGTH as limit } from "../orchestration/role-calls/contracts.js";

function registered(content: string) {
  return {
    kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
    result: { ok: true, tool: "test", content },
  } as const;
}

test("stored receipts retain legacy flags and reject malformed historical values", () => {
  const current = registered("Exact text\r\n");
  const legacy = {
    ...current,
    result: {
      ...current.result, progress: false, producedNewInformation: true,
      data: { mutationEvidence: true, entryId: 42 },
    },
  };
  for (const envelope of [current, legacy]) {
    const restored = normalizeCapabilityAdapterResult(envelope);
    expect(restored).toStrictEqual({ ok: true, value: envelope });
  }
  for (const key of ["progress", "producedNewInformation"]) {
    const malformed = { ...legacy, result: { ...legacy.result, [key]: "true" } };
    expect(normalizeCapabilityAdapterResult(malformed).ok).toBe(false);
  }
});

test.each(["", "\n", "a", "a\r\n"])("keeps a single primary body across the summary boundary with suffix %j", suffix => {
  const marker = "UNIQUE_OBSERVATION_START";
  const text = marker.padEnd(limit, "x") + suffix;
  const exactResult = registered(text);
  const row = {
    executionId: "capability-execution-1", callId: "call-1", capabilityId: "test", invocationAttempt: 1,
    declaredEffect: "observation", outcome: "succeeded",
    adapterResult: exactResult,
  } as const;
  const controls = buildRequestToolResultsMessage({ sourceRevision: 1, results: [row] });
  const payload = projectPayloadSettledEvidence([row]);
  const compactor = projectCompactionSourceInput(createCapabilityResultCompactionSource(row));
  for (const input of [controls.content, JSON.stringify(payload.results), compactor.content]) {
    expect(input.split(marker)).toHaveLength(2);
    expect(input).toContain(JSON.stringify(text));
  }
  expect(JSON.parse(compactor.content).adapterResult.result.content).toBe(text);
  expect(projectResultSummary({ exactResult })).toContain(marker);
});

test("the SDK declaration, independent change and exact text cross the same byte boundary", () => {
  const source = successResult({
    content: "first\r\n", summary: "Read.",
    change: { content: "  second  ", summary: "Saved." },
    data: { mutationEvidence: true },
  });
  const result = projectToolExecutionResult("test", { ...source, contextTextFields: ["content"] });
  expect(result).toEqual({
    ok: true, tool: "test", content: "first\r\n", summary: "Read.",
    data: { mutationEvidence: true }, change: { content: "  second  ", summary: "Saved." }, contextTextFields: ["content"],
  });
  const envelope = { ...registered(""), result };
  expect(normalizeCapabilityAdapterResult(envelope)).toEqual({ ok: true, value: envelope });
  for (const invalid of [
    { summary: "" }, { change: "text" }, { change: { summary: "missing" } },
    { change: { content: "text", other: true } }, { contextTextFields: ["other"] },
    { contextTextFields: ["content", "content"] }, { contextTextFields: ["change"] },
  ]) {
    expect(normalizeCapabilityAdapterResult({ ...envelope, result: { ...result, ...invalid } }).ok).toBe(false);
  }
});

test("a failed command keeps a separate change without claiming overall progress", () => {
  const change: ResultContent = { content: "Saved file", summary: "Saved file" };
  const source = failureResult({
    message: "Tests failed", errorCode: "check_failed", content: "failed 3", summary: "failed 3",
    change, progress: true, exitCode: 1, data: { mutationEvidence: true },
  });
  const result = projectToolExecutionResult("test", source);
  expect(result).toEqual({
    ok: false, tool: "test",
    content: "failed 3", change: { content: "Saved file" }, error: "Tests failed",
    errorCode: "check_failed", exitCode: 1, data: { mutationEvidence: true },
  });
  expect(change.summary).toBe("Saved file");
});

test("missing content or an invalid change is rejected at the tool boundary", () => {
  const source = successResult({ content: "Text" });
  for (const invalid of [
    { content: undefined }, { summary: "" }, { summary: "x".repeat(limit + 1) },
    { change: { summary: "Missing body" } }, { change: { content: "Text", extra: true } },
  ]) {
    expect(() => projectToolExecutionResult("test", { ...source, ...invalid } as typeof source))
      .toThrow("tool implementations must return ok and content");
  }
});

test("an identical bounded receipt cannot supersede distinct large observations", () => {
  const first = "x".repeat(limit + 1);
  const rows = [first, first.slice(0, -1) + "y"].map((text, index) => {
    const adapterResult = registered(text);
    return {
      executionId: String(index), callId: "call-1", invocationAttempt: index + 1, capabilityId: "example",
      declaredEffect: "observation", outcome: "succeeded",
      references: [{ kind: "tool_target", target: "document" }],
      adapterResult,
    } as const;
  });
  const receipts = rows.map(row => projectResultSummary({ exactResult: row.adapterResult }));
  expect(receipts[0]).toBe(receipts[1]);
  expect(projectCurrentRequestToolResults(rows)).toEqual(rows);
});

test.each([undefined, "Hello Kody", "File updated successfully"])(
  "one copy from the SDK through storage and handoff before any model projection (summary %s)", summary => {
    const result = projectToolExecutionResult("test", successResult({
      content: "Hello Kody", ...(summary ? { summary } : {}),
      change: { content: "Independent change", summary: "Change receipt" },
    }));
    const normalized = normalizeCapabilityAdapterResult({ ...registered(""), result });
    if (!normalized.ok) throw new Error(normalized.code);
    const execution = settleCapabilityExecutionRecord({
      executionId: "execution-1", callId: "call-1", capabilityId: "test", invocationAttempt: 1,
      declaredEffect: "mixed", status: "running", controlsJson: "{}",
      outcome: null, outcomeFingerprint: null,
    }, {
      outcome: "succeeded",
      exactResult: normalized.value,
    });
    const row = projectCanonicalRequestToolResult({ state: {} } as RoleCallLedgerHead, execution);
    const source = createCapabilityResultCompactionSource(row);
    for (const record of [execution, row, JSON.parse(source.content)]) {
      expect(record).not.toHaveProperty("content");
      expect(record).not.toHaveProperty("summary");
      expect(record).not.toHaveProperty("assessment");
    }
    const outputs = [JSON.stringify(execution), JSON.stringify(row), source.content,
      buildRequestToolResultsMessage({ sourceRevision: 1, results: [row] }).content,
      JSON.stringify(projectPayloadSettledEvidence([row]).results), projectCompactionSourceInput(source).content];
    for (const value of outputs) {
      for (const marker of ["Hello Kody", "Independent change", "Change receipt"])
        expect(value.split(marker)).toHaveLength(2);
      expect(value.split("File updated successfully")).toHaveLength(summary === "File updated successfully" ? 2 : 1);
    }
  },
);
