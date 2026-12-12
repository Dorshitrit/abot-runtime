import { describe, expect, test, vi } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderContextOverflowError } from "../../model-gateway/protocol/provider-context-overflow.js";
import { createRootCompactionFixture } from "./support/root-compaction-fixture.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { validateModelGatewayMessages } from "../../model-gateway/message-contract.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { createExecutionAgentCompactionController } from "../steps/execution-agent/compaction.js";
import { buildExecutionContinuationMessages } from "../steps/execution-agent/state-context.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation, readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";
import { isSemanticCheckpointMeasurement, semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

async function fifoFixture(consumer: "execution.decision" | "execution.response" = "execution.decision") {
  const compact = semanticContractFixture({
    policy: "execution-agent-v1",
    output(_attempt, messages) {
      const envelope = readCompactionEnvelope(messages);
      return JSON.stringify({
        continuation: compactContinuation(),
        sourceDigests: semanticCompactionReplacementSlots(envelope, ref => `Finding for ${ref}`),
      });
    },
  });
  const f = await createControlsEvidenceFixture({
    contextCompactionStore: compact.store, modelGatewayClient: compact.params.request.modelGatewayClient,
    modelPolicy: compact.params.request.modelPolicy, runnerConfig: compact.params.request.runnerConfig,
  });
  for (const name of ["one", "two", "three", "four"]) await f.addResult(`Original body: ${name}`, { target: name });
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const continuation = buildExecutionContinuationMessages(head, call);
  const calls = continuation.flatMap(message => message.toolCalls ?? []);
  const results = continuation.filter(message => message.role === "tool");
  const input: ChatMessage[] = [
    { role: "user", content: f.request.prompt }, { role: "assistant", content: "", toolCalls: calls }, ...results,
  ];
  const controller = () => createExecutionAgentCompactionController(f.request, {
    head, call, consumer, allowedConsumers: ["execution.decision", "execution.response"],
    steeringSnapshot: f.steering.snapshot(),
  });
  const prepare = (messages: readonly ChatMessage[], rawLimit: number, recompactFromSources?: true) => controller().getStages()[0]!.prepare(messages, {
    recompactFromSources,
    async assessConsumerInput(messages) {
      validateModelGatewayMessages(messages);
      const raw = messages.filter(message => message.role === "tool").length;
      return assessRequestMessagesBudget({ messages, measuredInputTokens: 100 + raw * 1000, budget: {
        contextWindowTokens: 500 + rawLimit * 1000, safetyReserveTokens: 0, outputReserveTokens: 0,
        attachmentReserveTokens: 0,
      } });
    },
  });
  return { compact, steering: f.steering, input, calls, results, controller, prepare };
}

test.each((["execution.decision", "execution.response"] as const).flatMap(consumer =>
  [1, 2, 3, 4].map(count => ({ consumer, count })),
))("$consumer summarizes the oldest $count results in a single four-file batch", async ({ consumer, count }) => {
  const { compact, input, calls, results, controller, prepare } = await fifoFixture(consumer);
  expect(controller().project(input)).toEqual(input);
  const outcome = await prepare(input, 4 - count);
  if (outcome.kind !== "prepared") throw Error("Expected FIFO summary");
  const prepared = outcome.preparation.messages;
  const prefix = calls.slice(0, count).map(({ callId }) => `tool-result:${callId}`);
  expect(compact.captured.flatMap(messages => readCompactionEnvelope(messages).newSources!.map(source => source.sourceRef))).toEqual(prefix);
  expect(prepared.flatMap(message => message.toolCalls ?? [])).toEqual(calls.slice(count));
  expect(prepared.filter(message => message.role === "tool")).toEqual(results.slice(count));
  const checkpointMessage = prepared.find(message => message.content.startsWith('{"kind":"runtime_semantic_compaction_checkpoint_v2"'));
  const checkpoint = JSON.parse(checkpointMessage!.content);
  const sourcesOnly = consumer === "execution.decision" && count < results.length;
  expect(checkpoint.continuation === undefined).toBe(sourcesOnly);
  expect(checkpoint.authority).toBe(sourcesOnly ? "passive_source_evidence" : "runtime_role_continuation");
  for (const ref of prefix) expect(JSON.stringify(prepared)).toContain(`Finding for ${ref}`);
  await outcome.preparation.commit();
  expect(controller().project(input)).toEqual(prepared);
  expect(compact.captured).toHaveLength(count);
  for (const [index, messages] of compact.captured.entries()) {
    const [source] = readCompactionEnvelope(messages).newSources!;
    expect(JSON.parse(source!.content).callArguments).toBe(calls[index]!.arguments);
  }
  if (count === 4) return;
  const tighter = await prepare(controller().project(input), 3 - count);
  if (tighter.kind !== "prepared") throw Error("Expected the next FIFO summary");
  expect(compact.captured).toHaveLength(count + 1);
  expect(readCompactionEnvelope(compact.captured.at(-1)!).newSources?.map(source => source.sourceRef))
    .toEqual([`tool-result:${calls[count]!.callId}`]);
  await tighter.preparation.commit();
  expect(controller().project(input)).toEqual(tighter.preparation.messages);
});

test.each(["recall_memory", "runtime_role"])("summarizes %s with its original arguments and keeps the native suffix valid", async name => {
  const { compact, input, results, calls, prepare, controller } = await fifoFixture();
  const args = name === "recall_memory" ? { query: "When was the lease signed?" } : { objective: "Find the invoice due date." };
  const native = { callId: "earlier-native-call", name, arguments: JSON.stringify(args) };
  const messages: ChatMessage[] = [
    input[0]!,
    { role: "assistant", content: "", toolCalls: [native] },
    { role: "tool", toolCallId: native.callId, toolName: name, content: "Earlier evidence" },
    ...input.slice(1),
  ];
  validateModelGatewayMessages(messages);
  const outcome = await prepare(messages, results.length);
  if (outcome.kind !== "prepared") throw Error("Expected native result summary");
  const [source] = readCompactionEnvelope(compact.captured[0]!).newSources!;
  expect(JSON.parse(source!.content)).toMatchObject({ toolCallId: native.callId, content: "Earlier evidence", callArguments: native.arguments });
  const projected = outcome.preparation.messages;
  validateModelGatewayMessages(projected);
  expect(projected.flatMap(message => message.toolCalls ?? [])).toEqual(calls);
  expect(projected.filter(message => message.role === "tool")).toEqual(results);
  expect(JSON.stringify(projected)).toContain("Finding for tool-result:earlier-native-call");
  await outcome.preparation.commit();
  expect(controller().project(messages)).toEqual(projected);
});

test.each(["execution.decision", "execution.response"] as const)(
  "%s keeps the latest capability pair when FIFO covers a capability and a role result",
  async consumer => {
    const { input, results, calls, compact, prepare, controller } = await fifoFixture(consumer);
    const roleCall = { callId: "role-call:call-2", name: "runtime_role", arguments: '{"objective":"Inspect the project"}' };
    const latestAction: ChatMessage = { role: "assistant", content: "", toolCalls: [calls[1]!] };
    const latestResult = results[1]!;
    const messages: ChatMessage[] = [
      input[0]!,
      { role: "assistant", content: "", toolCalls: [calls[0]!] },
      results[0]!,
      { role: "assistant", content: "", toolCalls: [roleCall] },
      { role: "tool", toolCallId: roleCall.callId, toolName: roleCall.name, content: "Project inspection complete" },
      latestAction, latestResult,
    ];
    validateModelGatewayMessages(messages);
    const outcome = await prepare(messages, 1);
    if (outcome.kind !== "prepared") throw Error("Expected FIFO summary");
    const projected = outcome.preparation.messages;
    validateModelGatewayMessages(projected);
    expect(compact.captured.flatMap(batch => readCompactionEnvelope(batch).newSources!.map(source => source.sourceRef)))
      .toEqual([`tool-result:${calls[0]!.callId}`, `tool-result:${roleCall.callId}`]);
    expect(projected.flatMap(message => message.toolCalls ?? [])).toEqual(latestAction.toolCalls);
    expect(projected.filter(message => message.role === "tool")).toEqual([latestResult]);
    await outcome.preparation.commit();
    expect(controller().project(messages)).toEqual(projected);
  },
);

test("regenerates every inherited result when a steer changes the checkpoint scope", async () => {
  const { compact, input, calls, controller, prepare, steering } = await fifoFixture();
  const original = await prepare(input, 0);
  if (original.kind !== "prepared") throw Error("Expected original checkpoint");
  await original.preparation.commit();
  const prior = compact.store.get(original.preparation.scopeId)!;
  const refs = calls.map(call => `tool-result:${call.callId}`);
  expect(prior.sourceDigests.map(source => source.sourceRef)).toEqual(refs);

  steering.append({ steerId: "compare", text: "Compare the four findings." });
  const inherited = controller().project(input);
  expect(inherited.filter(message => message.role === "tool")).toHaveLength(0);
  const beforeRecovery = compact.captured.length;
  const recovered = await prepare(inherited, 0, true);
  const restored = compact.captured.slice(beforeRecovery).flatMap(messages => readCompactionEnvelope(messages).newSources ?? []);
  for (const call of calls) {
    const source = restored.find(source => source.sourceRef === `tool-result:${call.callId}`);
    expect(JSON.parse(source!.content).callArguments).toBe(call.arguments);
  }
  if (recovered.kind !== "prepared") throw Error("Expected replacement checkpoint");
  expect(recovered.preparation.scopeId).not.toBe(prior.scopeId);
  expect(compact.store.get(recovered.preparation.scopeId)).toBeUndefined();
  await recovered.preparation.commit();
  const replacement = compact.store.get(recovered.preparation.scopeId)!;
  expect(replacement.sourceDigests).toEqual(prior.sourceDigests);
  for (const ref of refs) expect(JSON.stringify(recovered.preparation.messages)).toContain(`Finding for ${ref}`);
  expect(controller().project(input)).toEqual(recovered.preparation.messages);
  expect(compact.store.get(prior.scopeId)).toBe(prior);
});


describe.each(["execution.decision", "execution.response"] as const)("%s FIFO admission", step => {
  test.each([
    { scenario: "already fits", window: 34_000, original: 28_000, expectedRaw: 2 },
    { scenario: "hard overflow", window: 32_000, original: 28_000, expectedRaw: 0 },
    { scenario: "soft pressure", window: 100_000, original: 91_000, expectedRaw: 2 },
    { scenario: "provider rejects", window: 34_000, original: 28_000, expectedRaw: 0 },
  ])("$scenario", async ({ scenario, window, original, expectedRaw }) => {
    const f = await createRootCompactionFixture("execution-agent-v1", {
      response: step === "execution.response", batch: true, contextWindowTokens: window,
    });
    const providerRejection = scenario === "provider rejects";
    if (providerRejection) {
      f.invoke.mockRejectedValueOnce(new ModelGatewayInvocationError("http", "context overflow", {
        cause: new ProviderContextOverflowError(),
      }));
    }
    const counter = vi.mocked(f.request.modelGatewayClient.countInputTokens!);
    const measure = counter.getMockImplementation()!;
    // Provider overflow retries target 75% of 28,000. Only the second prefix fits.
    const tokensByRawCount = [providerRejection ? 21_000 : 26_000, 28_500, original];
    counter.mockImplementation(async input => {
      const measured = await measure(input);
      if (input.modelStep !== step || !measured || isSemanticCheckpointMeasurement(input.messages)) return measured;
      const raw = (input.messages as readonly ChatMessage[]).filter(message => message.role === "tool").length;
      return { ...measured, inputTokens: tokensByRawCount[raw]! };
    });
    await f.run();
    expect(f.rootInputs).toHaveLength(1);
    expect(f.rootInputs[0]!.filter(message => message.role === "tool")).toHaveLength(expectedRaw);
    const sourceRefs = f.modelInputs.filter(({ step }) => step === "context.compact")
      .flatMap(({ messages }) => {
        const envelope = JSON.parse(messages.at(-1)!.content);
        return envelope.newSources?.map((source: { sourceRef: string }) => source.sourceRef) ?? [];
      });
    expect(sourceRefs).toEqual(expectedRaw === 2 ? [] : ["tool-result:capability-execution-1", "tool-result:capability-execution-2"]);
    if (expectedRaw === 2) expect(f.modelInputs).toHaveLength(1);
    if (providerRejection) expect(f.invoke.mock.calls.filter(([input]) => input.modelStep === step)).toHaveLength(2);
  });
});
