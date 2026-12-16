import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage, ModelGatewayPolicyConfig, ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { applyAnthropicComputedOutputBudget } from "../../model-gateway/providers/anthropic/output-budget.js";
import { buildAnthropicMessagesPayload } from "../../model-gateway/providers/anthropic/payload.js";
import { createProviderEnvelopeFingerprint } from "../../model-gateway/providers/envelope-budget.js";
import { RequestModelStepInvoker } from "../model/invoke-step.js";
import { invokeStructuredModelStep, type StructuredModelParseResult } from "../model/invoke-structured-step.js";
import { ModelOutputIncompleteError } from "../model/provider-completion.js";
import { BOUND_REQUEST_MODEL_INVOCATION } from "../request/contracts.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createInMemorySessionStore } from "../adapters/in-memory-session-store.js";
import { createRequestSessionMemory, createSessionMemoryAwareCompactionController } from "../context/session-memory/index.js";
import { projectSessionMemoryMessages } from "../context/session-memory/projection.js";
import { createAdmissionFixture, createAdmissionController, createAdmissionStage } from "./support/compaction-admission-fixture.js";
import { ordinaryTurn, session } from "./support/initiative-session-memory-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const model = "claude-haiku-5-5";
const initialInput = 26_697;
const exhaustedOutput = 4_103;
const original: ChatMessage[] = [
  { role: "system", content: "Keep the active permission boundary." },
  { role: "user", content: "Continue from the observed result." },
  { role: "assistant", content: "", toolCalls: [{ callId: "settled", name: "read", arguments: "{}" }] },
  { role: "tool", toolCallId: "settled", toolName: "read", content: "Existing tool evidence." },
];
const reduced: ChatMessage[] = [
  ...original.slice(0, 2), { role: "system", content: "Verified checkpoint of the settled read." },
];
const format: ModelGatewayJsonSchemaFormat = {
  name: "test_decision", type: "json_schema", strict: true,
  schema: { type: "object", properties: { decision: { type: "string" } }, required: ["decision"] },
};
const cutoff = { text: "", meta: { providerCompletionReason: "max_tokens",
  usage: { inputTokens: initialInput, outputTokens: exhaustedOutput } } };
const accepted = { text: '{"decision":"respond"}', meta: { providerCompletionReason: "end_turn" } };
const policy: ModelGatewayPolicyConfig = {
  outputSafetyReserveTokens: 1_200, providers: { cloud: { type: "anthropic" } },
  profiles: { test: { provider: "cloud", model, contextWindowTokens: 32_000 } },
  defaults: { profileId: "test", steps: { "execution.decision": "execution.decision", "supervisor.decision": "supervisor.decision" } },
};

function setup(options: { policy?: ModelGatewayPolicyConfig; secondCount?: number; modelStep?: "execution.decision" | "supervisor.decision" } = {}) {
  const modelStep = options.modelStep ?? "execution.decision";
  const f = createAdmissionFixture({ modelStep });
  const modelPolicy = options.policy ?? policy;
  const view = { ...f.request, modelPolicy };
  const request = { ...view, modelSteps: new RequestModelStepInvoker(view),
    [BOUND_REQUEST_MODEL_INVOCATION]: true as const };
  const count = (messages: unknown) => {
    if (!Array.isArray(messages)) throw new Error("expected a complete provider message array");
    return messages.some(message => message.content === reduced[2]!.content) ? options.secondCount ?? 22_000 : initialInput;
  };
  f.countInputTokens.mockImplementation(async input => ({
    profileId: "test", provider: "anthropic", model, inputTokens: count(input.messages),
    source: "provider_input_token_count", contextWindowTokens: 32_000,
  }));
  const stage = createAdmissionStage("active_request", "bound result");
  stage.prepare.mockResolvedValue({ kind: "prepared", preparation: {
    messages: reduced, scopeId: stage.scopeId, sourceRevision: 5, coveredSourceCount: 1, commit: stage.commit,
  } });
  const controller = createAdmissionController([stage]);
  const parse = vi.fn<(text: string) => StructuredModelParseResult<string>>((text) =>
    text === accepted.text ? { ok: true, decision: "respond" }
      : { ok: false, stage: "decision", issues: [{ code: "invalid", path: "decision", message: "Choose an action." }] });
  const run = () => invokeStructuredModelStep({ request, modelStep, messages: original,
    boundSteeringVersion: 0, contextCompaction: controller, format, timeoutReason: "timed_out",
    invalidOutputReason: "invalid", parse });
  return { ...f, request, stage, parse, run, count };
}

test("a 32K Haiku decision can finish with a measured smaller input and a larger actual adapter allowance", async () => {
  const f = setup();
  const allowances: number[] = [];
  f.invoke.mockImplementation(async input => {
    const requestBody = { ...input, format, modelPolicy: policy };
    const invocation = resolveModelInvocation(requestBody);
    const payload = buildAnthropicMessagesPayload({ requestBody, invocation });
    applyAnthropicComputedOutputBudget({ requestBody, invocation, endpoint: "chat", fetchImpl: fetch,
      abortSignal: f.abort.signal, inputTokenMeasurement: { source: "provider_input_token_count", inputTokens: f.count(input.messages),
        providerEnvelopeFingerprint: createProviderEnvelopeFingerprint(payload) } }, payload);
    allowances.push(Number(payload.max_tokens));
    return allowances.length === 1 ? cutoff : accepted;
  });
  await expect(f.run()).resolves.toBe("respond");
  expect(allowances).toEqual([4_103, 8_800]);
  expect(f.parse.mock.calls.map(([text]) => text)).toEqual([accepted.text]);
  expect(f.stage.prepare.mock.calls[0]?.[1]).toMatchObject({ recompactFromSources: true, projectionRepair: {
    reason: "provider_output_incomplete", originalInputTokens: initialInput, targetInputTokens: 22_594,
  } });
  expect(f.stage.commit).toHaveBeenCalledOnce();
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(({ messages }) => messages)).toEqual([original, reduced]);
  expect(calls[1]!.abortSignal).toBe(calls[0]!.abortSignal);
  expect(calls[1]!.format).toBe(calls[0]!.format);
});

test("output recovery reuses the history checkpoint committed by the same EA decision", async () => {
  const f = setup();
  const record = session(ordinaryTurn(1));
  const repository = createInMemorySessionStore({ initialSessions: [record] });
  const compact = vi.fn(async () => "Prior work is settled.");
  const sessionMemory = createRequestSessionMemory({
    sessionId: record.id, session: record, scope: "execution_agent", repository, compactor: { compact },
  });
  const controller = createSessionMemoryAwareCompactionController(
    { ...f.request, sessionId: record.id, sessionMemory }, createAdmissionController([f.stage]),
  );
  const history = projectSessionMemoryMessages(sessionMemory.project());
  // The first admission fits after history compaction. Only the cutoff needs the active stage.
  f.countInputTokens.mockResolvedValueOnce({
    profileId: "test", provider: "anthropic", model, inputTokens: 29_000,
    source: "provider_input_token_count", contextWindowTokens: 32_000,
  });
  f.stage.prepare.mockImplementation(async messages => ({
    kind: "prepared", preparation: {
      messages: [...messages.slice(0, -original.length), ...reduced],
      scopeId: f.stage.scopeId, sourceRevision: 5, coveredSourceCount: 1, commit: f.stage.commit,
    },
  }));
  f.invoke.mockResolvedValueOnce(cutoff).mockResolvedValueOnce(accepted);
  await expect(invokeStructuredModelStep({
    request: f.request, modelStep: "execution.decision", messages: [...history, ...original],
    boundSteeringVersion: 0, contextCompaction: controller, format, timeoutReason: "timed_out",
    invalidOutputReason: "invalid", parse: f.parse,
  })).resolves.toBe("respond");
  const checkpoint = projectSessionMemoryMessages(sessionMemory.project());
  expect(sessionMemory.project().checkpointRevision).toBe(1);
  expect(compact).toHaveBeenCalledOnce();
  expect(f.stage.commit).toHaveBeenCalledOnce();
  expect(f.invoke.mock.calls.map(([input]) => input.messages)).toEqual([
    [...checkpoint, ...original], [...checkpoint, ...reduced],
  ]);
});

test("a second cutoff, even after an intervening schema repair, cannot start another headroom retry", async () => {
  const f = setup();
  f.invoke.mockResolvedValueOnce(cutoff).mockResolvedValueOnce({ text: "{}", meta: {} }).mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toBeInstanceOf(ModelOutputIncompleteError);
  expect(f.invoke).toHaveBeenCalledTimes(3);
  expect(f.parse.mock.calls.map(([text]) => text)).toEqual(["{}"]);
  expect(f.stage.prepare).toHaveBeenCalledOnce();
});

test("an unchanged consumer cannot cause a blind provider retry or commit", async () => {
  const f = setup({ secondCount: initialInput });
  f.invoke.mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toMatchObject({ code: "output_incomplete", providerOutputTokens: exhaustedOutput });
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.stage.commit).not.toHaveBeenCalled();
});

test("an estimated reduction cannot stand in for actual output headroom", async () => {
  const f = setup();
  const originalCounter = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(input => f.count(input.messages) < initialInput
    ? Promise.resolve(undefined) : originalCounter(input));
  f.invoke.mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toBeInstanceOf(ModelOutputIncompleteError);
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.stage.commit).not.toHaveBeenCalled();
});

test("a fixed profile allowance cannot gain output from shorter input even when it equals the physical limit", async () => {
  const f = setup({ policy: { ...policy, profiles: { test: { ...policy.profiles!.test!,
    generation: { parameters: { max_output_tokens: { mode: "value", value: exhaustedOutput } } } } } } });
  f.invoke.mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toBeInstanceOf(ModelOutputIncompleteError);
  expect(f.stage.prepare).not.toHaveBeenCalled();
  expect(f.invoke).toHaveBeenCalledOnce();
});

test("a different structured step does not opt into decision output recovery", async () => {
  const f = setup({ modelStep: "supervisor.decision" });
  f.invoke.mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toBeInstanceOf(ModelOutputIncompleteError);
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.stage.prepare).not.toHaveBeenCalled();
});

test("normal completion and transport failures retain their ordinary paths", async () => {
  const f = setup();
  f.invoke.mockResolvedValueOnce(accepted).mockRejectedValueOnce(new Error("network_failure"));
  await expect(f.run()).resolves.toBe("respond");
  await expect(f.run()).rejects.toThrow("network_failure");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.stage.prepare).not.toHaveBeenCalled();
});

test("cancellation during the reduction prevents both dispatch and commit", async () => {
  const f = setup();
  f.stage.prepare.mockImplementation(async () => {
    f.abort.abort(new Error("request_cancelled"));
    return { kind: "unavailable", reason: "no_eligible_sources" };
  });
  f.invoke.mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toThrow("request_cancelled");
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.stage.commit).not.toHaveBeenCalled();
});

test("the EA entrypoint recompacts a settled read and validates one fresh decision without replaying that action", async () => {
  const { executionCompactionSteeringFixture, STEERED_FACT, STEERED_RAW } =
    await import("./support/execution-compaction-steering-fixture.js");
  const f = await executionCompactionSteeringFixture({ modelPolicy: { ...policy,
    defaults: { profileId: "test", steps: { "execution.decision": "execution.decision",
      "execution.response": "execution.response", "capability.controls": "capability.controls",
      "context.compact": "context.compact" } } } });
  const before = f.ledger.current();
  const originalInvoke = f.invoke.getMockImplementation()!;
  let decisions = 0;
  f.invoke.mockImplementation(input => {
    if (input.modelStep === "execution.decision" && ++decisions === 1) return Promise.resolve(cutoff);
    return originalInvoke(input);
  });
  f.countInputTokens.mockImplementation(async input => ({
    inputTokens: input.modelStep === "execution.decision" && JSON.stringify(input.messages).includes(STEERED_RAW)
      ? initialInput : 1_000,
    provider: "anthropic", model, profileId: "test", contextWindowTokens: 32_000, source: "provider_input_token_count",
  }));
  await expect(f.run()).resolves.toMatchObject({ decision: { action: "respond" } });
  const decisionCalls = f.invoke.mock.calls.map(([call]) => call).filter(call => call.modelStep === "execution.decision");
  expect(decisionCalls).toHaveLength(2);
  expect(JSON.stringify(decisionCalls[0]!.messages)).toContain(STEERED_RAW);
  expect(JSON.stringify(decisionCalls[1]!.messages)).toContain(STEERED_FACT);
  expect(JSON.stringify(decisionCalls[1]!.messages)).not.toContain(STEERED_RAW);
  expect(f.invoke.mock.calls.some(([call]) => call.modelStep === "context.compact")).toBe(true);
  expect(f.ledger.current().state.capabilityExecutions).toEqual(before.state.capabilityExecutions);
  expect(f.ledger.current().state.capabilityExecutions[0]!.executionId).toBe(f.executionId);
});
