import { expect, test, vi } from "vitest";
import type { ModelGatewayClient } from "../ports.js";
import { runExecutionAgentAuthoredResponse } from "../steps/execution-agent/response-run.js";
import { createRootInvalidOutputLedger, createRootInvalidOutputRequest } from "./support/root-invalid-output-fixture.js";
import { type TestRequestSeed } from "./support/request-execution-scope.js";

async function fixture(maxResponseChars = 64, overrides: Partial<TestRequestSeed> = {}) {
  const invoke = vi.fn<ModelGatewayClient["invoke"]>();
  const request = createRootInvalidOutputRequest(invoke, "execution-agent-v1", overrides);
  const ledger = await createRootInvalidOutputLedger("execution-agent-v1", maxResponseChars);
  const head = ledger.current();
  const run = () => runExecutionAgentAuthoredResponse(request, {
    head, call: head.state.calls[0]!, steeringSnapshot: { version: 0, updates: [] },
  });
  return { invoke, run };
}

test.each(["length", "max_tokens", "max_output_tokens"])(
  "retains the visible EA answer on provider %s without another call", async (providerCompletionReason) => {
    const { invoke, run } = await fixture();
    const text = "  Partial text\nincluding whitespace ";
    invoke.mockImplementationOnce(async (input) => {
      input.onThinking?.("private reasoning");
      return { text, meta: { providerCompletionReason } };
    });
    await expect(run()).resolves.toEqual({ finalResponse: text, memoryCandidates: [], outputStopReason: "max_output_tokens" });
    expect(invoke).toHaveBeenCalledOnce();
  },
);

test.each([
  { name: "no visible text", text: " \n" },
  { name: "oversize response", text: "too large for the response contract", max: 5 },
  { name: "unknown reason containing length", text: "untrusted", reason: "unexpected length error" },
])("preserves incomplete-output handling for $name without retry", async ({ text, max, reason }) => {
  const { invoke, run } = await fixture(max);
  invoke.mockResolvedValueOnce({ text, meta: { providerCompletionReason: reason ?? "length" } });
  await expect(run()).rejects.toMatchObject({ code: "output_incomplete" });
  expect(invoke).toHaveBeenCalledOnce();
});

test("even valid-looking automation JSON must reach a complete terminal", async () => {
  const { invoke, run } = await fixture(64, { automationOutputContract: {
    type: "object", properties: { value: { type: "string", minLength: 1 } }, required: ["value"], additionalProperties: false,
  } });
  invoke.mockResolvedValueOnce({ text: '{"value":"prefix"}', meta: { providerCompletionReason: "max_tokens" } });
  await expect(run()).rejects.toMatchObject({ code: "output_incomplete" });
  expect(invoke).toHaveBeenCalledOnce();
});

test("never presents a partial structured memory envelope to the user", async () => {
  const { invoke, run } = await fixture(64, { longTermMemory: {
    enabled: true, retrieve: vi.fn(), processCandidates: vi.fn(), scheduleCandidates: vi.fn(),
    status: vi.fn(), list: vi.fn(), search: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), clear: vi.fn(),
  } });
  invoke.mockResolvedValueOnce({
    text: '{"finalResponse":"partial answer","memoryCandidates":[{"content":"private',
    meta: { providerCompletionReason: "max_output_tokens" },
  });
  await expect(run()).rejects.toMatchObject({ code: "output_incomplete" });
  expect(invoke.mock.calls[0]?.[0].format).toMatchObject({ type: "json_schema" });
  expect(invoke).toHaveBeenCalledOnce();
});
