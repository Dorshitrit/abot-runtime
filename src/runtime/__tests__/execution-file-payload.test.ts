import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelStepInvocationInput } from "../model/model-step-port.js";
import { ModelOutputIncompleteError } from "../model/provider-completion.js";
import { ModelInputBudgetExceededError } from "../context/request-context-budget.js";
import { ModelProviderFailure } from "../model/provider-failure.js";
import { ModelGatewayInvocationError, ModelGatewayOutputLimitError } from "../../model-gateway/client/invocation-error.js";
import { ProviderContextOverflowError } from "../../model-gateway/protocol/provider-context-overflow.js";
import { normalizePayloadAuthoringResult } from "../adapters/registered-tool-worker-capabilities/payload-authoring-result.js";
import { routeFilePayloadAuthor } from "../request/execution-file-payload/author.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { filePayloadFixture, filePayloadInput } from "./support/execution-file-payload-fixture.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each(["\uFEFFשלום\r\n", "", "  without newline  "])("isolated file author preserves exact output bytes with one invocation: %j", async (body) => {
  const f = await filePayloadFixture();
  const invoke = vi.fn(async (input: ModelStepInvocationInput<unknown>) =>
    input.accept(filePayloadOutput(input.messages, body), { outputLength: body.length, providerCompletionReason: "stop" }, f.request.abortSignal));
  const legacy = { author: vi.fn() };
  const author = routeFilePayloadAuthor({ ...f.request, modelSteps: { invoke } } as typeof f.request,
    legacy, resolveRequestExecutionPolicy("execution-agent-v1").authority);
  await expect(author.author(filePayloadInput())).resolves.toEqual({ status: "authored", body });
  expect(invoke).toHaveBeenCalledOnce();
  expect(invoke.mock.calls[0]![0]).toMatchObject({ modelStep: "execution.file_payload.raw", boundSteeringVersion: 0 });
  expect(invoke.mock.calls[0]![0]).not.toHaveProperty("format");
  expect(invoke.mock.calls[0]![0]).not.toHaveProperty("contextRetention");
  expect(invoke.mock.calls[0]![0].contextCompaction).toBeDefined();
  expect(legacy.author).not.toHaveBeenCalled();
});

test("SUPER source-bound requests are rejected and ordinary legacy payloads pass through unchanged", async () => {
  const f = await filePayloadFixture();
  const legacy = { author: vi.fn(async () => ({ status: "authored" as const, body: "LEGACY_BYTES" })) };
  const author = routeFilePayloadAuthor(f.request, legacy,
    resolveRequestExecutionPolicy("supervisor-worker-v1").authority);
  await expect(author.author(filePayloadInput())).resolves.toEqual({ status: "failed", code: "payload_context_invalid" });
  const { preparedPayload: _prepared, ...ordinary } = filePayloadInput();
  await expect(author.author(ordinary)).resolves.toEqual({ status: "authored", body: "LEGACY_BYTES" });
  expect(legacy.author).toHaveBeenCalledExactlyOnceWith(ordinary);
  expect(f.invoke).not.toHaveBeenCalled();
});

test("invalid exact-edit output returns once without hidden model repair", async () => {
  const f = await filePayloadFixture();
  f.invoke.mockImplementation(async (input) => ({ text: filePayloadOutput(input.messages, '{"edits":[],"edits":[]}'), meta: {} }));
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority);
  const input = filePayloadInput();
  await expect(author.author({ ...input, preparedPayload: { ...input.preparedPayload!, responseFormat: "json" } }))
    .resolves.toEqual({ status: "failed", code: "payload_model_output_invalid" });
  expect(f.invoke).toHaveBeenCalledOnce();
});

test("oversized exact source is rejected by the existing context manager before authoring", async () => {
  const f = await filePayloadFixture();
  f.countInputTokens.mockResolvedValue({ inputTokens: 50_000, profileId: "test", provider: "openai",
    model: "test", contextWindowTokens: 32_000, source: "provider_input_token_count" });
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority);
  await expect(author.author(filePayloadInput())).resolves.toEqual({ status: "failed", code: "payload_context_budget_exceeded",
    inputBudget: { measurement: "measured", inputTokens: 50_000, availableInputTokens: 30_800 } });
  expect(f.invoke).not.toHaveBeenCalled();
});

test("a local token estimate is distinguished from a provider measurement", async () => {
  const f = await filePayloadFixture();
  f.countInputTokens.mockResolvedValue(undefined);
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority);
  const input = filePayloadInput();
  const result = await author.author({ ...input, preparedPayload: { ...input.preparedPayload!,
    context: { ...input.preparedPayload!.context, sourceText: "word ".repeat(60_000) } } });
  expect(result).toMatchObject({ status: "failed", code: "payload_context_budget_exceeded",
    inputBudget: { availableInputTokens: 30_800, measurement: "estimated" } });
  expect(f.invoke).not.toHaveBeenCalled();
});

test.each([
  { label: "plugin byte limit", body: "oversized", reason: "stop", maxBytes: 3, code: "payload_body_too_large" },
  { label: "incomplete output", body: "complete-looking", reason: "length", maxBytes: 100, code: "payload_output_limit_exceeded" },
])("$label fails once without a repair request", async ({ body, reason, maxBytes, code }) => {
  const f = await filePayloadFixture();
  const invoke = vi.fn(async (input: ModelStepInvocationInput<unknown>) =>
    input.accept(filePayloadOutput(input.messages, body), { outputLength: body.length, providerCompletionReason: reason }, f.request.abortSignal));
  const author = routeFilePayloadAuthor({ ...f.request, modelSteps: { invoke } } as typeof f.request,
    { author: vi.fn() }, resolveRequestExecutionPolicy("execution-agent-v1").authority);
  const input = filePayloadInput();
  await expect(author.author({ ...input, preparedPayload: { ...input.preparedPayload!,
    context: { ...input.preparedPayload!.context, maxBytes } } }))
    .resolves.toEqual({ status: "failed", code });
  expect(invoke).toHaveBeenCalledOnce();
});

const providerOverflow = new ModelGatewayInvocationError("http", "context rejected", { cause: new ProviderContextOverflowError() });
const strictOutputLimit = new ModelGatewayOutputLimitError("openai response incomplete: max_output_tokens");
test("a strict provider cutoff uses the shared retry and cannot write truncated file bytes", async () => {
  const f = await filePayloadFixture();
  f.invoke.mockRejectedValue(strictOutputLimit);
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority);
  await expect(author.author(filePayloadInput())).resolves.toEqual({ status: "failed", code: "payload_output_limit_exceeded" });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.invoke.mock.calls[1]![0].messages)).not.toContain(strictOutputLimit.message);
});
test("keeps the direct provider overflow when compaction of a locally fitting file input is exhausted", async () => {
  const f = await filePayloadFixture();
  f.invoke.mockRejectedValueOnce(providerOverflow);
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority);
  await expect(author.author(filePayloadInput())).resolves.toEqual({ status: "failed", code: "payload_context_budget_exceeded" });
  expect(f.countInputTokens).toHaveBeenCalled();
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.invoke.mock.calls[0]![0].modelStep).toBe("execution.file_payload.raw");
});

test.each([
  { error: new ModelProviderFailure("execution.file_payload.raw", providerOverflow), code: "payload_context_budget_exceeded" },
  { error: new ModelProviderFailure("context.compact", providerOverflow), code: "payload_compaction_budget_exceeded" },
  { error: new ModelProviderFailure("execution.decision", providerOverflow), code: "payload_model_invocation_failed" },
  { error: new ModelInputBudgetExceededError("request_context_final_envelope_exceeds_window", "context.compact"), code: "payload_compaction_budget_exceeded" },
  { error: new ModelInputBudgetExceededError("request_context_final_envelope_exceeds_window", "execution.decision"), code: "payload_context_invalid" },
  { error: new Error("context_compaction_input_exceeds_budget"), code: "payload_compaction_budget_exceeded" },
  { error: new Error("context_compaction_source_slice_exceeds_budget"), code: "payload_compaction_budget_exceeded" },
  { error: new ModelProviderFailure("context.compact", new ModelGatewayInvocationError("http", "context_compaction_source_slice_exceeds_budget")), code: "payload_context_invalid" },
  { error: new ModelOutputIncompleteError({ outputLength: 0, providerCompletionReason: "max_output_tokens" }, "execution.file_payload.raw"), code: "payload_output_limit_exceeded" },
  { error: new ModelProviderFailure("context.compact", strictOutputLimit), code: "payload_model_invocation_failed" },
  { error: new ModelOutputIncompleteError({ outputLength: 0, providerCompletionReason: "max_tokens" }, "context.compact"), code: "payload_model_invocation_failed" },
  { error: new Error("context_compaction_projection_not_reduced"), code: "payload_context_invalid" },
  { error: new Error("context_compaction_checkpoint_receipt_invalid"), code: "payload_context_invalid" },
  { error: new Error("model_provider_context_overflow"), code: "payload_model_invocation_failed" },
])("attributes only a bound file-author failure ($code)", async ({ error, code }) => {
  const f = await filePayloadFixture();
  const invoke = vi.fn().mockRejectedValue(error);
  const author = routeFilePayloadAuthor({ ...f.request, modelSteps: { invoke } }, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority);
  await expect(author.author(filePayloadInput())).resolves.toEqual({ status: "failed", code });
  expect(invoke).toHaveBeenCalledOnce();
});

test("only bounded over-budget facts reach the file adapter", () => {
  const inputBudget = { inputTokens: 103, availableInputTokens: 100, measurement: "estimated" };
  const failure = { status: "failed", code: "payload_context_budget_exceeded", inputBudget };
  expect(normalizePayloadAuthoringResult(failure, 0, 100)).toEqual(failure);
  for (const malformed of [
    { ...failure, unrelated: "private" },
    { ...failure, inputBudget: { ...inputBudget, rawOutput: "private" } },
    { ...failure, inputBudget: { ...inputBudget, inputTokens: 10 } },
    { ...failure, inputBudget: { ...inputBudget, inputTokens: Infinity } },
    { ...failure, inputBudget: { ...inputBudget, measurement: "other" } },
  ]) {
    expect(normalizePayloadAuthoringResult(malformed, 0, 100)).toEqual({ status: "failed", code: "payload_author_result_invalid" });
  }
});
