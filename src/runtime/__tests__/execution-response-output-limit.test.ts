import { expect, test, vi } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import type { ChatMessage } from "../../model-gateway/types.js";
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
  return { invoke, run, request };
}

test.each(["length", "max_tokens", "max_output_tokens"])(
  "continues one validated EA answer after %s using only its bounded Unicode tail", async (providerCompletionReason) => {
    const { invoke, run } = await fixture(2_000);
    const text = "  OMITTED_PREFIX\n" + "🦊".repeat(600) + "\nincluding whitespace ";
    invoke.mockImplementationOnce(async (input) => {
      input.onThinking?.("private reasoning");
      return { text, meta: { providerCompletionReason } };
    }).mockImplementationOnce(async (input) => {
      const messages = input.messages as ChatMessage[];
      expect(messages.slice(0, -2)).toEqual(invoke.mock.calls[0]![0].messages);
      expect(messages.slice(-2).map(message => message.role)).toEqual(["user", "system"]);
      const tail = JSON.parse(messages.at(-2)!.content);
      expect(tail.kind).toBe("runtime_answer_tail_v1");
      expect(tail.precedingText + tail.anchor).toBe(Array.from(text).slice(-256).join(""));
      expect(Array.from(tail.anchor)).toHaveLength(24);
      expect(messages.at(-1)!.content).not.toContain(tail.anchor);
      expect(JSON.stringify(messages)).not.toMatch(/OMITTED_PREFIX|private reasoning/);
      return { text: tail.anchor + "preserved.", meta: { providerCompletionReason: "stop" } };
    });
    await expect(run()).resolves.toEqual({ finalResponse: text + "preserved.", memoryCandidates: [] });
    expect(invoke).toHaveBeenCalledTimes(2);
  },
);

const prefix = "The answer ends here";
const anchor = "ends here";
const limited = { text: prefix, meta: { providerCompletionReason: "length" } };
const partial = { finalResponse: prefix, memoryCandidates: [], outputStopReason: "max_output_tokens" };

test.each([
  { name: "no anchor", text: "an unrelated continuation" },
  { name: "restarted answer", text: prefix + " again" },
  { name: "repeated anchor", text: anchor + anchor + " again" },
  { name: "no progress", text: anchor + "   " },
  { name: "too long after joining", text: anchor + "!".repeat(45) },
  { name: "unknown cutoff", text: anchor + " suffix", reason: "unexpected length error" },
])("retains the prefix and its stop marker on $name", async ({ text, reason }) => {
  const { invoke, run } = await fixture();
  invoke.mockResolvedValueOnce(limited).mockResolvedValueOnce({ text, meta: { providerCompletionReason: reason } });
  await expect(run()).resolves.toEqual(partial);
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("one more cutoff can extend a prefix without clearing its stop marker", async () => {
  const { invoke, run } = await fixture();
  invoke.mockResolvedValueOnce(limited).mockResolvedValueOnce({ ...limited, text: anchor + " and" });
  await expect(run()).resolves.toEqual({ ...partial, finalResponse: prefix + " and" });
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("skips continuation if the validated answer uses the entire character allowance", async () => {
  const { invoke, run } = await fixture(prefix.length);
  invoke.mockResolvedValueOnce(limited);
  await expect(run()).resolves.toEqual(partial);
  expect(invoke).toHaveBeenCalledOnce();
});

test("a provider failure on the optional continuation preserves the original answer", async () => {
  const { invoke, run } = await fixture();
  invoke.mockResolvedValueOnce(limited).mockRejectedValueOnce(new ModelGatewayInvocationError("network", "offline"));
  await expect(run()).resolves.toEqual(partial);
  expect(invoke).toHaveBeenCalledTimes(2);
});

test.each(["over budget", "unmeasurable"])("preserves the validated prefix if the continuation is %s", async reason => {
  const invoke = vi.fn<ModelGatewayClient["invoke"]>().mockResolvedValueOnce(limited);
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => {
    const continuation = JSON.stringify(input.messages).includes("runtime_answer_tail_v1");
    if (continuation && reason === "unmeasurable") throw new Error("bridge_input_token_count_failed");
    return {
      inputTokens: continuation ? 127_000 : 126_760,
      profileId: "invalid-output-test", provider: "ollama", model: "invalid-output-test",
      contextWindowTokens: 128_000, source: "provider_input_token_count",
    };
  });
  const { run } = await fixture(64, { modelGatewayClient: { invoke, countInputTokens, invokeRaw: vi.fn() } });
  await expect(run()).resolves.toEqual(partial);
  expect(invoke).toHaveBeenCalledOnce();
  expect(JSON.stringify(countInputTokens.mock.calls[1]![0].messages)).toContain("runtime_answer_tail_v1");
});

test("a replacement for empty output shares its one claim with repairs and visible continuations", async () => {
  const { invoke, run } = await fixture();
  invoke.mockResolvedValueOnce({ ...limited, text: "  " }).mockResolvedValueOnce({ text: "", meta: {} })
    .mockResolvedValueOnce(limited);
  await expect(run()).resolves.toEqual(partial);
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(invoke.mock.calls)).not.toContain("runtime_answer_tail_v1");
});

test("cancellation wins over an already validated prefix and its continuation", async () => {
  const abort = new AbortController();
  const failure = new Error("cancelled");
  const { invoke, run, request } = await fixture(64, { abortSignal: abort.signal });
  invoke.mockResolvedValueOnce(limited).mockImplementationOnce(async () => {
    abort.abort(failure);
    return { text: anchor + ".", meta: {} };
  });
  await expect(run()).rejects.toBe(failure);
  expect(request.onAnswerToken).not.toHaveBeenCalled();
});

test.each([
  { name: "no visible text", text: " \n", calls: 2 },
  { name: "oversize response", text: "too large for the response contract", max: 5 },
  { name: "unknown reason containing length", text: "untrusted", reason: "unexpected length error" },
])("preserves incomplete-output handling for $name", async ({ text, max, reason, calls }) => {
  const { invoke, run } = await fixture(max);
  invoke.mockResolvedValue({ text, meta: { providerCompletionReason: reason ?? "length" } });
  await expect(run()).rejects.toMatchObject({ code: "output_incomplete" });
  expect(invoke).toHaveBeenCalledTimes(calls ?? 1);
});

test("even valid-looking automation JSON must reach a complete terminal", async () => {
  const { invoke, run } = await fixture(64, { automationOutputContract: {
    type: "object", properties: { value: { type: "string", minLength: 1 } }, required: ["value"], additionalProperties: false,
  } });
  invoke.mockResolvedValue({ text: '{"value":"prefix"}', meta: { providerCompletionReason: "max_tokens" } });
  await expect(run()).rejects.toMatchObject({ code: "output_incomplete" });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke.mock.calls[1]![0].format).toEqual(invoke.mock.calls[0]![0].format);
  expect(JSON.stringify(invoke.mock.calls[1]![0].messages)).not.toMatch(/runtime_answer_tail_v1|prefix/);
});

test("never presents a partial structured memory envelope to the user", async () => {
  const { invoke, run } = await fixture(64, { longTermMemory: {
    enabled: true, retrieve: vi.fn(), processCandidates: vi.fn(), scheduleCandidates: vi.fn(),
    status: vi.fn(), list: vi.fn(), search: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), clear: vi.fn(),
  } });
  invoke.mockResolvedValue({
    text: '{"finalResponse":"partial answer","memoryCandidates":[{"content":"private',
    meta: { providerCompletionReason: "max_output_tokens" },
  });
  await expect(run()).rejects.toMatchObject({ code: "output_incomplete" });
  expect(invoke.mock.calls[0]?.[0].format).toMatchObject({ type: "json_schema" });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(invoke.mock.calls[1]![0].messages)).not.toMatch(/runtime_answer_tail_v1|partial answer/);
});
