import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage, ModelGatewayPolicyConfig, ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { applyAnthropicComputedOutputBudget } from "../../model-gateway/providers/anthropic/output-budget.js";
import { buildAnthropicMessagesPayload } from "../../model-gateway/providers/anthropic/payload.js";
import { createProviderEnvelopeFingerprint } from "../../model-gateway/providers/envelope-budget.js";
import { RequestModelStepInvoker } from "../model/invoke-step.js";
import { invokeStructuredModelStep, type StructuredModelParseResult } from "../model/invoke-structured-step.js";
import { ModelOutputIncompleteError } from "../model/provider-completion.js";
import { createContextAdmissionError } from "../context/request-context-budget.js";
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
  return { ...f, request, stage, controller, parse, run, count };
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
    reason: "provider_output_incomplete", originalInputTokens: initialInput, targetInputTokens: initialInput - 1,
  } });
  expect(f.stage.commit).toHaveBeenCalledOnce();
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(({ messages }) => messages)).toEqual([original, reduced]);
  expect(calls[1]!.abortSignal).toBe(calls[0]!.abortSignal);
  expect(calls[1]!.format).toBe(calls[0]!.format);
});

test("a first active checkpoint can recover measured output space without doubling the allowance", async () => {
  const { createRetainedResultFixture } = await import("./support/retained-result-fixture.js");
  const { compactContinuation, readCompactionEnvelope } = await import("./support/semantic-compaction-contract-fixture.js");
  const { semanticCompactionReplacementSlots, isSemanticCheckpointMeasurement } = await import("./support/semantic-compaction-replacement-fixture.js");
  const { runExecutionAgentDecision } = await import("../steps/execution-agent/run.js");
  const f = await createRetainedResultFixture({content: "Read.", stdout: "NEW_SOURCE_CONTENT"}, {
    modelPolicy: {...policy, defaults: {profileId: "test", steps: {
      "execution.decision": "execution.decision", "execution.response": "execution.response",
      "capability.controls": "capability.controls", "context.compact": "context.compact",
    }}},
  });
  function inputSize(messages: unknown) {
    const wire = JSON.stringify(messages);
    if (wire.includes("NEW_SOURCE_CONTENT")) return 23_710;
    if (isSemanticCheckpointMeasurement(messages)) return 2_836;
    return wire.includes("New result inspected.") ? 18_401 : 16_201;
  }
  f.countInputTokens.mockImplementation(async input => ({
    inputTokens: input.modelStep === "execution.decision" ? inputSize(input.messages) : 1_000,
    profileId: "test", provider: "anthropic", model, contextWindowTokens: 32_000, source: "provider_input_token_count",
  }));
  const allowances: number[] = [];
  f.invoke.mockImplementation(async input => {
    if (input.modelStep === "context.compact") {
      const envelope = readCompactionEnvelope(input.messages as ChatMessage[]);
      return {text: JSON.stringify({continuation: compactContinuation({currentState: "New result inspected."}),
        sourceDigests: semanticCompactionReplacementSlots(envelope, () => "New result inspected.")}), meta: {}};
    }
    expect(input.modelStep).toBe("execution.decision");
    allowances.push(32_000 - 1_200 - inputSize(input.messages));
    if (allowances.length === 1) {
      return {text: "", meta: {providerCompletionReason: "max_tokens", usage: {inputTokens: 23_710, outputTokens: 7_090}}};
    }
    return {text: JSON.stringify({decision: {action: "respond"}}), meta: {}};
  });
  const result = await runExecutionAgentDecision(f.request, {head: f.head, call: f.call, steeringSnapshot: f.steering.snapshot(),
    allowPlanner: false, allowAuditor: false, includeTitle: false, includeAcknowledgement: false});
  expect(result.decision.action).toBe("respond");
  expect(allowances).toEqual([7_090, 12_399]);
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(["execution.decision", "context.compact", "execution.decision"]);
  expect(f.ledger.current()).toBe(f.head);
});

test("after two lookups, a cut EA decision can reuse a verified checkpoint without recompacting the same source", async () => {
  const { createRetainedResultFixture } = await import("./support/retained-result-fixture.js");
  const { runtimeCapsule } = await import("./support/execution-controls-evidence-fixture.js");
  const { compactContinuation, readCompactionEnvelope } = await import("./support/semantic-compaction-contract-fixture.js");
  const { semanticCompactionReplacementSlots } = await import("./support/semantic-compaction-replacement-fixture.js");
  const { runExecutionAgentDecision } = await import("../steps/execution-agent/run.js");
  const { projectLookupEvidence } = await import("../steps/execution-agent/result-range-context.js");
  const f = await createRetainedResultFixture({content: "Read.", stdout: "EARLIER_ROW\nLATEST_ROW\n"}, {
    modelPolicy: {...policy, defaults: {profileId: "test", steps: {
      "execution.decision": "execution.decision", "execution.response": "execution.response",
      "capability.controls": "capability.controls", "context.compact": "context.compact",
    }}},
  });
  const steeringSnapshot = f.steering.snapshot();
  const lookupKind = "runtime_retained_result_lookup_v1";
  function inputSize(messages: unknown) {
    const wire = JSON.stringify(messages);
    if (!runtimeCapsule(messages, lookupKind)) return wire.includes("EARLIER_ROW") ? 32_000 : 1_000;
    if (!wire.includes("LATEST_ROW")) return 19_000;
    // Both excerpts exhaust output. Dropping the optional earlier one frees space
    // but cannot double the output allowance (which would require 17,102).
    return wire.includes("EARLIER_ROW") ? 23_951 : 20_800;
  }
  f.countInputTokens.mockImplementation(async input => ({
    inputTokens: input.modelStep === "execution.decision" ? inputSize(input.messages) : 1_000,
    profileId: "test", provider: "anthropic", model, contextWindowTokens: 32_000, source: "provider_input_token_count",
  }));
  let decisions = 0;
  let compactions = 0;
  f.invoke.mockImplementation(async input => {
    if (input.modelStep === "context.compact") {
      compactions++;
      const envelope = readCompactionEnvelope(input.messages as ChatMessage[]);
      return {text: JSON.stringify({continuation: compactContinuation(),
        sourceDigests: semanticCompactionReplacementSlots(envelope, () => "Report inspected.")}), meta: {}};
    }
    expect(input.modelStep).toBe("execution.decision");
    const turn = ++decisions;
    if (turn <= 2) {
      const catalog = runtimeCapsule(input.messages, "runtime_retained_result_ranges_v1");
      const [source] = catalog!.sources as [{resultRef: string}];
      return {text: JSON.stringify({decision: {action: "read_result_lines", resultRef: source.resultRef,
        field: "stdout", startLine: turn - 1, endLine: turn - 1}}), meta: {}};
    }
    if (turn === 3) {
      expect(inputSize(input.messages)).toBe(23_951);
      return {text: "", meta: {providerCompletionReason: "max_tokens", usage: {inputTokens: 23_951, outputTokens: 6_849}}};
    }
    expect(inputSize(input.messages)).toBe(20_800);
    expect(runtimeCapsule(input.messages, lookupKind)).toMatchObject({startLine: 1});
    expect(runtimeCapsule(input.messages, "runtime_retained_result_coverage_v1")).toMatchObject({omittedLookupCount: 1});
    return {text: JSON.stringify({decision: {action: "respond"}}), meta: {}};
  });
  const result = await runExecutionAgentDecision(f.request, {head: f.head, call: f.call, steeringSnapshot,
    allowPlanner: false, allowAuditor: false, includeTitle: false, includeAcknowledgement: false});
  expect(result.decision.action).toBe("respond");
  expect(compactions).toBe(1);
  expect(decisions).toBe(4);
  expect(f.ledger.current()).toBe(f.head);
  const evidence = projectLookupEvidence(f.request, f.head, f.call, steeringSnapshot.version, "decision");
  expect(JSON.stringify(evidence.earlier)).toContain("EARLIER_ROW");
});

test("a smaller optional view cannot skip compaction while a new source remains", async () => {
  const f = setup();
  const optional: ChatMessage = {role: "user", content: "Older lookup excerpt"};
  const exhausted = vi.fn(() => false);
  Object.assign(f.controller, {
    hasExhaustedVerifiedCompactionSources: exhausted,
    projectOptionalProviderContext(messages: readonly ChatMessage[]) {
      if (!messages.includes(original[3]!)) return;
      return {rowCount: 1, render: (count: number) => count ? [...messages, optional] : messages};
    },
  });
  f.countInputTokens.mockImplementation(async input => ({
    inputTokens: JSON.stringify(input.messages).includes(optional.content) ? initialInput :
      Math.min(24_000, f.count(input.messages)),
    profileId: "test", provider: "anthropic", model, contextWindowTokens: 32_000, source: "provider_input_token_count",
  }));
  f.invoke.mockResolvedValueOnce(cutoff).mockResolvedValueOnce(accepted);
  await expect(f.run()).resolves.toBe("respond");
  expect(exhausted).toHaveBeenCalled();
  expect(f.stage.prepare).toHaveBeenCalledOnce();
  expect(f.stage.commit).toHaveBeenCalledOnce();
  expect(f.invoke.mock.calls.map(([input]) => input.messages)).toEqual([[...original, optional], reduced]);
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

test("an unchanged consumer gets one factual retry and no compaction commit", async () => {
  const f = setup({ secondCount: initialInput });
  f.invoke.mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toMatchObject({ code: "output_incomplete", providerOutputTokens: exhaustedOutput });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  const retry = f.invoke.mock.calls[1]![0];
  expect(retry.messages).toEqual([original[0],
    { role: "system", content: expect.stringMatching(/cut off.*output token limit.*shorter.*complete/i) }, ...original.slice(1)]);
  expect(f.countInputTokens.mock.calls.at(-1)![0].messages).toEqual(retry.messages);
  expect(f.parse).not.toHaveBeenCalled();
  expect(f.stage.commit).not.toHaveBeenCalled();
});

test("missing the smaller recovery target by a token does not invalidate the original admitted decision", async () => {
  const f = setup({ secondCount: initialInput });
  f.stage.prepare.mockImplementation(async (_messages, context) => {
    const measured = await context!.assessConsumerInput!(reduced, f.abort.signal);
    expect(measured.fits).toBe(false);
    expect(measured.budget.availableInputTokens).toBe(initialInput - 1);
    throw createContextAdmissionError("context_compaction_envelope_exceeds_available_input", "execution.decision", measured);
  });
  f.invoke.mockResolvedValueOnce(cutoff).mockResolvedValueOnce(accepted);
  await expect(f.run()).resolves.toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.invoke.mock.calls[1]![0].messages).toContain(original[3]);
  expect(f.stage.commit).not.toHaveBeenCalled();
});

test.each(["context.compact", "super.compact.merge"] as const)("a spent %s cannot exhaust the parent decision's retry", async step => {
  const f = setup();
  f.stage.prepare.mockRejectedValue(new ModelOutputIncompleteError({ outputLength: 0, providerCompletionReason: "length" }, step));
  f.invoke.mockResolvedValueOnce(cutoff).mockResolvedValueOnce(accepted);
  await expect(f.run()).resolves.toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.stage.prepare).toHaveBeenCalledOnce();
  expect(f.stage.commit).not.toHaveBeenCalled();
});

test("an unrelated stage failure never authorizes reuse of the original input", async () => {
  const f = setup();
  const failure = new Error("context_compaction_envelope_exceeds_available_input");
  f.stage.prepare.mockRejectedValue(failure);
  f.invoke.mockResolvedValueOnce(cutoff);
  await expect(f.run()).rejects.toBe(failure);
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
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.invoke.mock.calls[1]![0].messages).toContain(original[3]);
  expect(f.stage.commit).not.toHaveBeenCalled();
});

test("a fixed profile allowance cannot gain output from shorter input even when it equals the physical limit", async () => {
  const f = setup({ policy: { ...policy, profiles: { test: { ...policy.profiles!.test!,
    generation: { parameters: { max_output_tokens: { mode: "value", value: exhaustedOutput } } } } } } });
  f.invoke.mockResolvedValue(cutoff);
  await expect(f.run()).rejects.toBeInstanceOf(ModelOutputIncompleteError);
  expect(f.stage.prepare).not.toHaveBeenCalled();
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.invoke.mock.calls[1]![0].messages).toContain(original[3]);
});

test("the same measured recovery applies to a Supervisor decision", async () => {
  const f = setup({ modelStep: "supervisor.decision" });
  f.invoke.mockResolvedValueOnce(cutoff).mockResolvedValueOnce(accepted);
  await expect(f.run()).resolves.toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.stage.prepare).toHaveBeenCalledOnce();
  expect(f.stage.commit).toHaveBeenCalledOnce();
});

test("a 32K decision without sources can recover even when all 14,200 output tokens yielded no visible text", async () => {
  const f = setup();
  f.stage.prepare.mockResolvedValue({ kind: "unavailable", reason: "no_eligible_sources" });
  f.countInputTokens.mockImplementation(async ({ messages }) => ({
    profileId: "test", provider: "anthropic", model, contextWindowTokens: 32_000,
    source: "provider_input_token_count", inputTokens: Array.isArray(messages) && messages.length === 2 ? 16_600 : 16_612,
  }));
  f.invoke.mockResolvedValueOnce({ text: "", meta: { providerCompletionReason: "max_tokens",
    usage: { inputTokens: 16_600, outputTokens: 14_200, reasoningTokens: 9_677 } } }).mockResolvedValueOnce(accepted);
  const messages = original.slice(0, 2);
  const decision = await invokeStructuredModelStep({ request: f.request, modelStep: "execution.decision", messages,
    contextCompaction: f.controller, format, timeoutReason: "timed_out", invalidOutputReason: "invalid", parse: f.parse });
  expect(decision).toBe("respond");
  expect(f.stage.commit).not.toHaveBeenCalled();
  expect(f.parse.mock.calls.map(([text]) => text)).toEqual([accepted.text]);
  expect(f.invoke).toHaveBeenCalledTimes(2);
  const retry = f.invoke.mock.calls[1]![0];
  expect(retry.messages).toEqual([messages[0],
    { role: "system", content: expect.stringMatching(/cut off.*output token limit.*shorter.*complete/i) }, messages[1]]);
  expect(f.countInputTokens.mock.calls.at(-1)![0].messages).toEqual(retry.messages);
  expect(retry.format).toBe(format);
  expect(messages).toHaveLength(2);
});

test.each(["over budget", "count failed", "cancelled"])("a factual retry is never dispatched if its measured envelope is %s", async reason => {
  const f = setup();
  const first = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementationOnce(first).mockImplementation(async input => {
    if (reason === "cancelled") f.abort.abort(new Error("request_cancelled"));
    if (reason !== "over budget") throw new Error("bridge_input_token_count_failed");
    return { ...(await first(input))!, inputTokens: 26_705 };
  });
  f.invoke.mockResolvedValueOnce({ text: accepted.text, meta: { providerCompletionReason: "length" } });
  await expect(f.run()).rejects.toThrow(reason === "cancelled" ? "request_cancelled" : "output_incomplete");
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.parse).not.toHaveBeenCalled();
  expect(f.stage.commit).not.toHaveBeenCalled();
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

test.each([false, true])("the EA entrypoint recovers a cut decision without replaying settled actions (prior checkpoint: %s)", async prior => {
  const { executionCompactionSteeringFixture, STEERED_FACT, STEERED_RAW } =
    await import("./support/execution-compaction-steering-fixture.js");
  const { readCompactionEnvelope } = await import("./support/semantic-compaction-contract-fixture.js");
  const f = await executionCompactionSteeringFixture({ modelPolicy: { ...policy,
    defaults: { profileId: "test", steps: { "execution.decision": "execution.decision",
      "execution.response": "execution.response", "capability.controls": "capability.controls",
      "context.compact": "context.compact" } } } });
  const fresh = prior ? "NEW_OBSERVATION_".repeat(400) : STEERED_RAW;
  f.countInputTokens.mockImplementation(async input => {
    const messages = JSON.stringify(input.messages);
    const pressure = prior && messages.includes(STEERED_RAW) ? 32_000 : messages.includes(fresh) ? initialInput : 1_000;
    return {
      inputTokens: input.modelStep === "execution.decision" ? pressure : 1_000,
      provider: "anthropic", model, profileId: "test", contextWindowTokens: 32_000, source: "provider_input_token_count",
    };
  });
  if (prior) {
    await expect(f.run()).resolves.toMatchObject({ decision: { action: "respond" } });
    await f.addResult(fresh, { target: "follow-up.txt" });
    f.invoke.mockClear();
  }
  const before = f.ledger.current();
  const originalInvoke = f.invoke.getMockImplementation()!;
  let decisions = 0;
  f.invoke.mockImplementation(input => {
    if (input.modelStep === "execution.decision" && ++decisions === 1) return Promise.resolve(cutoff);
    return originalInvoke(input);
  });
  await expect(f.run()).resolves.toMatchObject({ decision: { action: "respond" } });
  const decisionCalls = f.invoke.mock.calls.map(([call]) => call).filter(call => call.modelStep === "execution.decision");
  expect(decisionCalls).toHaveLength(2);
  expect(JSON.stringify(decisionCalls[0]!.messages)).toContain(fresh);
  expect(JSON.stringify(decisionCalls[1]!.messages)).toContain(STEERED_FACT);
  expect(JSON.stringify(decisionCalls[1]!.messages)).not.toContain(fresh);
  const compactions = f.invoke.mock.calls.map(([call]) => call).filter(call => call.modelStep === "context.compact");
  expect(compactions).toHaveLength(1);
  const envelope = readCompactionEnvelope(compactions[0]!.messages as readonly ChatMessage[]);
  expect(JSON.stringify(envelope.newSources)).toContain(fresh);
  if (prior) {
    expect(JSON.stringify(decisionCalls[0]!.messages)).toContain(STEERED_FACT);
    expect(JSON.stringify(envelope.newSources)).not.toContain(STEERED_RAW);
    expect(envelope.previousContinuation).toBeDefined();
  }
  expect(f.ledger.current().state.capabilityExecutions).toEqual(before.state.capabilityExecutions);
  expect(f.ledger.current().state.capabilityExecutions[0]!.executionId).toBe(f.executionId);
});
