import { describe, expect, test } from "vitest";
import {
  mutationSuccessResult,
  successResult,
  PLUGIN_RESULT_SERIALIZED_MAX_BYTES,
  type ToolImplementationOutput,
  type ToolResultBudget,
} from "../../plugin-sdk/index.js";
import { projectToolExecutionResult } from "../../capabilities/tool-result-normalization.js";
import { observeExternalResult } from "../adapters/registered-tool-worker-capabilities/result-observer.js";

function observeResult(
  result: ToolImplementationOutput,
  effect?: "mutating" | "mixed" | "read_only",
) {
  return observeExternalResult(
    {
      status: "executed",
      effect,
      result: projectToolExecutionResult("example_publish", result),
      completionActions: result.actions ?? [],
    },
    effect,
  ).result;
}

describe("plugin result settlement", () => {
  test("the deprecated helper keeps the same receipt as successResult", () => {
    const input = Object.freeze({
      content: "The article was published.",
      data: Object.freeze({
        entry: Object.freeze({ id: "entry-123", version: 2 }),
        receipt: Object.freeze({ requestId: "api-request", persisted: true }),
      }),
      actions: [{ type: "publish", target: "entry-123" }],
    });
    const result = mutationSuccessResult(input);
    expect(result).toEqual({ ok: true, ...input });
    expect(result).toEqual(successResult(input));
    expect(observeResult(result)).toMatchObject({
      outcome: "succeeded",
      exactResult: { result: { ...result, tool: "example_publish" } },
    });
  });

  test.each([true, false])("only ok=%s decides a plugin outcome, including legacy receipts", (ok) => {
    const minimal = { ok, content: "Receipt" };
    const data = {
      mutationEvidence: true, currentStateEvidence: true, stateAlreadySatisfied: true,
      observationMeta: { kind: "volatile_external", carryPolicy: "never" },
      receipt: { id: 123 },
    } as const;
    const legacy = { ...minimal, data, progress: true, producedNewInformation: true };
    for (const receipt of [minimal, legacy]) {
      const observed = observeResult(receipt);
      expect(observed.outcome).toBe(ok ? "succeeded" : "failed");
      expect(observed).not.toHaveProperty("observedEffect");
      expect(observed.exactResult).toEqual({
        kind: "registered_tool_execution_result_v1",
        status: "executed",
        authority: "registered_plugin",
        result: { tool: "example_publish", ...minimal, ...(receipt === legacy ? { data } : {}) },
      });
    }
  });

  test("native declarations still require a matching internal receipt", () => {
    const result = successResult({
      content: "Current article.",
      data: { id: "entry-123" },
    });
    expect(result.data).toEqual({ id: "entry-123" });
    expect(observeResult(result, "read_only")).toMatchObject({
      outcome: "succeeded",
    });
    expect(observeResult(result, "mutating")).toMatchObject({
      outcome: "failed",
    });
    const confirmed = { ...result, data: { mutationEvidence: true } };
    for (const effect of ["mixed", "mutating"] as const) {
      expect(observeResult(confirmed, effect)).toMatchObject({
        outcome: "succeeded"
      });
    }
  });

  test("the host budget sees the exact receipt before accepting the result", () => {
    let assessed: ToolImplementationOutput | undefined;
    const budget: ToolResultBudget = {
      assess(result) {
        assessed = result;
        const bytes = Buffer.byteLength(JSON.stringify(result));
        return {
          fits: false,
          serializedBytes: bytes,
          envelopeBytes: bytes,
          maxBytes: bytes - 1,
        };
      },
    };
    const result = mutationSuccessResult(
      { content: "Published.", data: { id: "entry-123" } },
      budget,
    );
    expect(assessed).toEqual({ ok: true, content: "Published.", data: { id: "entry-123" } });
    expect(result).toMatchObject({
      ok: false,
      errorCode: "plugin_result_too_large",
    });
    expect(result.data?.mutationEvidence).not.toBe(true);
    expect(observeResult(result)).toMatchObject({
      outcome: "failed",
    });
  });

  test("oversized or cyclic receipts do not report mutation success", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cases = [
      {
        data: { payload: "x".repeat(PLUGIN_RESULT_SERIALIZED_MAX_BYTES) },
        code: "plugin_result_too_large",
      },
      { data: cyclic, code: "plugin_result_not_json_safe" },
    ];
    for (const { data, code } of cases) {
      const result = mutationSuccessResult({ content: "Published.", data });
      expect(result).toMatchObject({ ok: false, errorCode: code });
      expect(result.data?.mutationEvidence).not.toBe(true);
    }
  });
});
