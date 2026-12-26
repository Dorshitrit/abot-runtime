import { describe, expect, test } from "vitest";

import type { ToolExecutionResult } from "../../capabilities/tool-types.js";
import {
  ROLE_CALL_RESULT_MAX_LENGTH,
  ROLE_CAPABILITY_CONTENT_MAX_LENGTH,
} from "../orchestration/role-calls/index.js";
import { summarizeObservation } from "../orchestration/capability-adapters/observation-output.js";
import { projectResultReceipt, projectResultSummary } from "../orchestration/capability-adapters/result-content.js";
import { observeExternalResult } from "../adapters/registered-tool-worker-capabilities/result-observer.js";

const WINDOW_HEADER = [
  "Coverage: characters 0-10000 of 22589 (partial)",
  "Returned characters: 10000; omitted before window: 0; remaining after window: 12589.",
  "Next start_char: 10000",
].join("\n");

function observation(output: string): ToolExecutionResult {
  return {
    ok: true,
    tool: "generic_reader",
    content: output,
    producedNewInformation: true,
    data: { source: "canonical-only", opaqueFact: 17 },
  };
}

describe("observation output summary projection", () => {
  test("a runtime assessment does not replace the original body, even on failure", () => {
    const content = "Partial tool response";
    const receipt = projectResultReceipt({
      exactResult: { kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
        result: { ok: false, tool: "example", content, error: "Incomplete", summary: "Tool summary" } },
      assessment: { content: "Independent assessment" },
    });
    expect(receipt.summary).toBe("Incomplete");
    expect(JSON.parse(receipt.content)).toEqual({
      content, summary: "Tool summary", assessment: "Independent assessment",
    });
  });

  test.each([0, 1])("identical receipt texts need only one copy (extra characters: %i)", (extra) => {
    const content = "a".repeat(ROLE_CAPABILITY_CONTENT_MAX_LENGTH + extra);
    const receipt = projectResultReceipt({
      exactResult: { kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
        result: { ok: true, tool: "example", summary: "Description", content, change: { content } } },
      assessment: { content: "Description" },
    });
    expect(receipt).toEqual({ summary: "Description", content });
  });

  test("the reviewer budgets long producer text together with independent evidence", () => {
    const content = "a".repeat(ROLE_CAPABILITY_CONTENT_MAX_LENGTH + 1);
    const receipt = projectResultReceipt({
      exactResult: { kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
        result: { ok: true, tool: "example", summary: "Description", content, change: { content: "Change" } } },
      assessment: { content: "Independent assessment" },
    });
    expect(receipt.summary).toBe("Description");
    expect(JSON.parse(receipt.content)).toEqual({ content, change: "Change", assessment: "Independent assessment" });
  });

  test.each(["read_only", "mixed"] as const)(
    "keeps bounded coverage visible without changing %s evidence",
    (effect) => {
      const execution = observation(`${WINDOW_HEADER}\n${"x".repeat(10_000)}`);
      const before = JSON.stringify(execution);
      const observed = observeExternalResult(
        {
          status: "executed",
          effect,
          result: execution,
          completionActions: [],
        },
        effect,
      );
      expect(observed.result).toMatchObject({
        outcome: "succeeded",
        exactResult: {
          kind: "registered_tool_execution_result_v1",
          result: { content: execution.content, data: execution.data },
        },
      });
      expect(observed.result).not.toHaveProperty("summary");
      expect(observed.result).not.toHaveProperty("content");
      expect(projectResultReceipt(observed.result)).toEqual({ content: execution.content });
      expect(projectResultSummary(observed.result)).toContain(WINDOW_HEADER);
      expect(
        projectResultSummary(observed.result).endsWith(execution.content.slice(0, 512)),
      ).toBe(true);
      expect(projectResultSummary(observed.result)).toContain(
        `${execution.content.length - 512} omitted`,
      );
      expect(projectResultSummary(observed.result).length).toBeLessThanOrEqual(
        ROLE_CALL_RESULT_MAX_LENGTH,
      );
      expect(JSON.stringify(execution)).toBe(before);
    },
  );

  test("keeps short receipts and bounds large standalone previews", () => {
    const shortOutput = "An unrelated observation.";
    expect(summarizeObservation(shortOutput)).toBe(shortOutput);
    const canonicalOnlyOutput = "q".repeat(ROLE_CAPABILITY_CONTENT_MAX_LENGTH + 1);
    const preview = summarizeObservation(canonicalOnlyOutput);
    expect(preview.endsWith("q".repeat(512))).toBe(true);
    expect(preview).toContain(`${canonicalOnlyOutput.length - 512} omitted`);
  });

  test("previews an opaque prefix without inferring coverage from data keys", () => {
    const execution = observation("opaque prefix\n" + "q".repeat(9_000));
    const input = {
      status: "executed" as const,
      effect: "read_only" as const,
      result: execution,
      completionActions: [],
    };
    const baseline = observeExternalResult(input, "read_only");
    const withUnrelatedData = observeExternalResult(
      {
        ...input,
        result: {
          ...execution,
          data: { startChar: 0, endChar: 10_000, totalCharacters: 22_589 },
        },
      },
      "read_only",
    );
    expect(projectResultSummary(withUnrelatedData.result)).toBe(projectResultSummary(baseline.result));
    expect(projectResultReceipt(withUnrelatedData.result).content).toBe(execution.content);
    expect(
      projectResultSummary(baseline.result).endsWith(execution.content.slice(0, 512)),
    ).toBe(true);
  });

  test("does not split a Unicode character at the preview boundary", () => {
    const output = "a".repeat(511) + "🧪" + "b".repeat(9_000);
    const projected = summarizeObservation(output);
    expect(projected.endsWith("a".repeat(511))).toBe(true);
    expect(projected).toContain(`${output.length - 511} omitted`);
  });
});
