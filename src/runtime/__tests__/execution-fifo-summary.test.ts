import { describe, expect, test, vi } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderContextOverflowError } from "../../model-gateway/protocol/provider-context-overflow.js";
import { createRootCompactionFixture } from "./support/root-compaction-fixture.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { validateModelGatewayMessages } from "../../model-gateway/message-contract.js";
import { buildMemoryRecallMessagePair } from "../long-term-memory/recall-continuation.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { assessOptionalProviderProjection } from "../model/optional-provider-assessment.js";
import { createExecutionAgentCompactionController } from "../steps/execution-agent/compaction.js";
import { applyRunNote, projectRunNotes } from "../steps/execution-agent/run-notes.js";
import { buildExecutionContinuationMessages } from "../steps/execution-agent/state-context.js";
import { toolSearchResultMessage } from "../steps/execution-agent/tool-search.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation, readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";
import { isSemanticCheckpointMeasurement, semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

async function fifoFixture(consumer: "execution.decision" | "execution.response" = "execution.decision",
  runNotes?: "notes" | "sources", findings: string[] = []) {
  const compact = semanticContractFixture({
    policy: "execution-agent-v1",
    output(_attempt, messages) {
      const envelope = readCompactionEnvelope(messages);
      return JSON.stringify({
        continuation: compactContinuation({ completed: ["Prior inspection recorded."], findings }),
        sourceDigests: semanticCompactionReplacementSlots(envelope, ref => runNotes
          ? `Finding for ${ref} ${"evidence ".repeat(24)}detail from fold ${_attempt}` : `Finding for ${ref}`),
      });
    },
  });
  const f = await createControlsEvidenceFixture({
    contextCompactionStore: compact.store, modelGatewayClient: compact.params.request.modelGatewayClient,
    modelPolicy: compact.params.request.modelPolicy, runnerConfig: compact.params.request.runnerConfig,
  });
  for (const name of ["one", "two", "three", "four"]) await f.addResult(`Original body: ${name}`, { target: runNotes ? "shared/" + name : name });
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const continuation = buildExecutionContinuationMessages(head, call);
  const calls = continuation.flatMap(message => message.toolCalls ?? []);
  const results = continuation.filter(message => message.role === "tool");
  let notebook = runNotes ? projectRunNotes(f.request, head, call.callId, undefined, runNotes) : undefined;
  const input: ChatMessage[] = [
    { role: "user", content: f.request.prompt }, { role: "assistant", content: "", toolCalls: calls }, ...results,
    ...(notebook ? [notebook.message] : []),
  ];
  const controller = () => createExecutionAgentCompactionController(f.request, {
    head, call, consumer, runNotes: notebook, allowedConsumers: ["execution.decision", "execution.response"],
    steeringSnapshot: f.steering.snapshot(),
  });
  const prepare = (messages: readonly ChatMessage[], rawLimit: number, recovery?: true | "cutoff") => controller().getStages()[0]!.prepare(messages, {
    recompactFromSources: recovery ? true : undefined,
    ...(recovery === "cutoff" ? { projectionRepair: {
      reason: "provider_output_incomplete" as const, originalInputTokens: 2_100,
      candidateInputTokens: 2_100, targetInputTokens: 500,
    } } : {}),
    async assessConsumerInput(messages) {
      validateModelGatewayMessages(messages);
      const raw = messages.filter(message => message.role === "tool").length;
      return assessRequestMessagesBudget({ messages, measuredInputTokens: 100 + raw * 1000, budget: {
        contextWindowTokens: 500 + rawLimit * 1000, safetyReserveTokens: 0, outputReserveTokens: 0,
        attachmentReserveTokens: 0,
      } });
    },
  });
  function openNote(text: string) {
    applyRunNote(f.request, head, call.callId, f.steering.snapshot(), { action: "run_notes", mode: "search", text });
    notebook = projectRunNotes(f.request, head, call.callId)!;
    input[input.length - 1] = notebook.message;
  }
  return { compact, steering: f.steering, input, calls, results, controller, prepare, openNote };
}

test("source-only decisions and the next compaction retain cross-source findings exactly once", async () => {
  const findings = ["The two records disagree about when processing stopped."];
  const { compact, input, prepare, controller, calls, results } = await fifoFixture("execution.decision", "sources", findings);
  const firstInput: ChatMessage[] = [input[0]!, { role: "assistant", content: "", toolCalls: calls.slice(0, 2) },
    ...results.slice(0, 2), input.at(-1)!];
  const first = await prepare(firstInput, 0);
  if (first.kind !== "prepared") throw Error("Expected first compaction");
  await first.preparation.commit();
  const decision = controller().project(firstInput);
  const later = controller().project(input);
  const history = runtimeCapsule(later, "runtime_semantic_compaction_checkpoint_v2");
  expect(history?.historicalFindings).toEqual(findings);
  expect(history?.continuation).toBeUndefined();
  expect(later.filter(message => message.role === "tool")).toEqual(results.slice(2));
  const next = await prepare(later, 0);
  if (next.kind !== "prepared") throw Error("Expected second compaction");
  const checkpoint = runtimeCapsule(decision, "runtime_semantic_compaction_checkpoint_v2");
  expect(checkpoint?.continuation).toMatchObject({ findings });
  expect(readCompactionEnvelope(compact.captured[1]!).previousContinuation?.findings).toEqual(findings);
  await next.preparation.commit();
  const updated = controller().project(input);
  expect(runtimeCapsule(updated, "runtime_semantic_compaction_checkpoint_v2")?.historicalFindings).toBeUndefined();
  for (const messages of [decision, later, compact.captured[1]!, updated]) {
    expect(JSON.stringify(messages).split(findings[0]!)).toHaveLength(2);
  }
});

test("a cut decision folds new results with the verified checkpoint without replaying the prior documents", async () => {
  const findings = ["The two prior reports disagree."];
  const { compact, input, calls, results, prepare, controller } = await fifoFixture("execution.decision", "sources", findings);
  const first = await prepare([
    input[0]!, { role: "assistant", content: "", toolCalls: calls.slice(0, 2) },
    ...results.slice(0, 2), input.at(-1)!,
  ], 0);
  if (first.kind !== "prepared") throw Error("Expected initial checkpoint");
  await first.preparation.commit();
  const prior = compact.store.get(first.preparation.scopeId)!;
  const start = compact.captured.length;
  const recovered = await prepare(controller().project(input), 0, "cutoff");
  if (recovered.kind !== "prepared") throw Error("Expected incremental recovery");
  expect(compact.captured.slice(start)).toHaveLength(1);
  const envelope = readCompactionEnvelope(compact.captured[start]!);
  expect(envelope).not.toHaveProperty("previousSourceDigests");
  expect(envelope.newSources?.map(row => row.sourceKey)).toEqual(["source_2", "source_3"]);
  expect(envelope.previousContinuation?.findings).toEqual(findings);
  expect(envelope.newSources?.map(row => row.sourceRef)).toEqual(calls.slice(2).map(call => `tool-result:${call.callId}`));
  expect(envelope.newSources?.map(row => JSON.parse(row.content).callArguments)).toEqual(calls.slice(2).map(call => call.arguments));
  expect(compact.store.get(prior.scopeId)).toBe(prior);
  await recovered.preparation.commit();
  const next = compact.store.get(prior.scopeId)!;
  expect(next.sourceDigests.slice(0, 2)).toEqual(prior.sourceDigests);
  expect(next.sourceDigests.map(row => row.sourceRef)).toEqual(calls.map(call => `tool-result:${call.callId}`));
  for (const row of next.sourceDigests) {
    expect(compact.store.materializeSource(row.sourceRef, row.sourceFingerprint)).toBeDefined();
  }
  validateModelGatewayMessages(recovered.preparation.messages);
});

test("historical findings yield to new evidence under pressure without changing the checkpoint", async () => {
  const findings = ["The first two sources agree.", "The last two sources differ."];
  const { compact, input, controller, prepare } = await fifoFixture("execution.decision", "sources", findings);
  const full = await prepare(input, 0);
  if (full.kind !== "prepared") throw Error("Expected checkpoint");
  await full.preparation.commit();
  const extra = { callId: "new", name: "observe", arguments: "{}" };
  const result: ChatMessage = { role: "tool", toolName: extra.name, toolCallId: extra.callId, content: "New observation" };
  const owner = controller();
  const view = owner.project([...input, { role: "assistant", content: "", toolCalls: [extra] }, result]);
  const plan = owner.projectOptionalProviderContext?.(view);
  if (!plan) throw Error("Expected historical findings to participate in admission");
  const read = (messages: readonly ChatMessage[]) => runtimeCapsule(messages, "runtime_semantic_compaction_checkpoint_v2");
  for (const available of [0, 1, 2]) {
    const selected = await assessOptionalProviderProjection(plan, async messages => {
      const count = (read(messages)?.historicalFindings as string[] | undefined)?.length ?? 0;
      const assessment = assessRequestMessagesBudget({ messages, measuredInputTokens: 100 + count * 100, budget: {
        contextWindowTokens: 100 + available * 100, safetyReserveTokens: 0, outputReserveTokens: 0, attachmentReserveTokens: 0,
      } });
      return { assessment, messages: [...messages] };
    });
    expect(selected.assessment.fits).toBe(true);
    const history = read(selected.messages);
    expect(history?.historicalFindings ?? []).toEqual(findings.slice(0, available));
    expect(history?.omittedHistoricalFindingCount ?? 0).toBe(findings.length - available);
    expect(history?.historicalCompleted).toEqual(["Prior inspection recorded."]);
    expect(history?.continuation).toBeUndefined();
    expect(selected.messages).toContainEqual(result);
  }
  expect(compact.store.get(full.preparation.scopeId)?.continuation.findings).toEqual(findings);
});

test("run notes archive all four results together even when one summary would suffice", async () => {
  const { compact, input, prepare, controller } = await fifoFixture("execution.decision", "notes");
  const outcome = await prepare(input, 3);
  if (outcome.kind !== "prepared") throw Error("Expected run notes");
  await outcome.preparation.commit();
  const stored = compact.store.get(outcome.preparation.scopeId)!;
  const view = controller().project(input);
  expect(stored.sourceDigests).toHaveLength(4);
  expect(compact.captured).toHaveLength(1);
  expect(stored.sourceDigests.every(row => row.digest.endsWith("detail from fold 1"))).toBe(true);
  expect(view.some(message => message.role === "tool")).toBe(false);
  expect(view[0]).toEqual(input[0]);
  const index = (messages: readonly ChatMessage[]) => JSON.parse(messages.find(
    row => row.content.includes('"runtime_run_notes_v1"'))!.content).notes;
  expect(index(outcome.preparation.messages)).toEqual(["one", "two", "three", "four"].map((target, i) =>
    ({ id: "#" + (i + 1), title: "Compacted " + target })));
  expect(index(view)).toEqual(index(outcome.preparation.messages));
  expect(JSON.stringify(view)).not.toContain("Finding for");
  expect(JSON.stringify(view)).not.toContain("detail from fold");
});

test("a later compaction clears the open excerpts only when committed and keeps the original notes", async () => {
  const { compact, input, prepare, controller, calls, results, openNote } = await fifoFixture("execution.decision", "notes");
  const first = await prepare([
    input[0]!, { role: "assistant", content: "", toolCalls: calls.slice(0, 2) }, ...results.slice(0, 2),
  ], 0);
  if (first.kind !== "prepared") throw Error("Expected first run notes");
  await first.preparation.commit();
  openNote("#1 detail");
  openNote("#2 detail");
  const visible = () => JSON.stringify(controller().project(input)).split("detail from fold 1").length - 1;
  expect(visible()).toBe(2);
  const second = await prepare(controller().project(input), 0);
  if (second.kind !== "prepared") throw Error("Expected second run notes");
  expect(JSON.stringify(second.preparation.messages)).not.toContain("detail from fold");
  expect(visible()).toBe(2);
  await second.preparation.commit();
  expect(visible()).toBe(0);
  openNote("#2 detail");
  expect(visible()).toBe(1);
  const stored = compact.store.get(second.preparation.scopeId)!;
  expect(stored.sourceDigests[0]!.digest).toContain("detail from fold 1");
  expect(stored.sourceDigests[3]!.digest).toContain("detail from fold 2");
  expect(readCompactionEnvelope(compact.captured[1]!)).not.toHaveProperty("previousSourceDigests");
  expect(JSON.stringify(compact.captured[1])).not.toContain("detail from fold");
});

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
  expect(checkpoint.historicalCompleted).toEqual(sourcesOnly ? ["Prior inspection recorded."] : undefined);
  expect(checkpoint.authority).toBe(sourcesOnly ? "passive_source_evidence" : "runtime_role_continuation");
  for (const ref of prefix) expect(JSON.stringify(prepared)).toContain(`Finding for ${ref}`);
  await outcome.preparation.commit();
  expect(JSON.stringify(prepared)).not.toContain("laterRecordedResultCount");
  expect(JSON.stringify(compact.store.get(outcome.preparation.scopeId)!)).not.toContain("laterRecordedResultCount");
  expect(controller().project(input)).toEqual(prepared);
  expect(compact.captured).toHaveLength(count);
  for (const [index, messages] of compact.captured.entries()) {
    const envelope = readCompactionEnvelope(messages);
    expect(envelope).toHaveProperty("active.laterRecordedResultCount", results.length - index - 1);
    const [source] = envelope.newSources!;
    expect(JSON.parse(source!.content).callArguments).toBe(calls[index]!.arguments);
  }
  if (count === 4) return;
  const tighter = await prepare(controller().project(input), 3 - count);
  if (tighter.kind !== "prepared") throw Error("Expected the next FIFO summary");
  expect(compact.captured).toHaveLength(count + 1);
  const next = readCompactionEnvelope(compact.captured.at(-1)!);
  expect(next).toHaveProperty("active.laterRecordedResultCount", results.length - count - 1);
  expect(next.newSources?.map(source => source.sourceRef)).toEqual([`tool-result:${calls[count]!.callId}`]);
  await tighter.preparation.commit();
  expect(controller().project(input)).toEqual(tighter.preparation.messages);
});

test.each(["sources", "notes"] as const)("a new result preserves prior work without making an old plan current (%s)", async mode => {
  const findings = ["The control is already created dynamically."];
  const { input, prepare, controller, steering } = await fifoFixture("execution.decision", mode, findings);
  const full = await prepare(input, 0);
  if (full.kind !== "prepared") throw Error("Expected checkpoint");
  await full.preparation.commit();
  const read = (messages: readonly ChatMessage[]) => JSON.parse(controller().project(messages).find(
    row => row.content.startsWith('{"kind":"runtime_semantic_compaction_checkpoint_v2"'))!.content);
  expect(read(input).continuation.completed).toEqual(["Prior inspection recorded."]);
  const extra = { callId: "opaque-id", name: "unrelated_operation", arguments: "{}" };
  const later: ChatMessage[] = [...input, { role: "assistant", content: "", toolCalls: [extra] },
    { role: "tool", toolName: extra.name, toolCallId: extra.callId, content: "A newer observation" }];
  const history = read(later);
  expect(history.authority).toBe("passive_source_evidence");
  expect(history.historicalCompleted).toEqual(["Prior inspection recorded."]);
  expect(history.historicalFindings).toEqual(mode === "sources" ? findings : undefined);
  expect(history.continuation).toBeUndefined();
  expect(JSON.stringify(history)).not.toContain("Verify the target.");
  // With no lookup offered, sources retain their digests. A notebook can reopen them.
  expect(JSON.stringify(history.coveredSources).includes("detail from fold")).toBe(mode === "sources");
  const otherSource = { role: "user" as const, content: JSON.stringify({
    kind: "runtime_child_result", resultRef: "another-result", summary: "Updated evidence.",
  }) };
  expect(read([...input, otherSource])).toEqual(history);
  const recall = buildMemoryRecallMessagePair({ recallId: "recall-1", query: "prior facts" }, "Prior fact");
  expect(read([...input, ...recall])).toEqual(history);
  const search = toolSearchResultMessage("available references", []);
  expect(read([...input, search])).toEqual(read(input));
  expect(read([...later, search, ...recall, otherSource])).toEqual(history);
  steering.append({ steerId: "clarification", text: "Write the answer in Hebrew." });
  expect(read(input)).toEqual(history);
  expect(read(later)).toEqual(history);
  steering.append({ steerId: "switch", text: "Change the objective." });
  expect(read(later)).toEqual(history);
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
  const recoveryInputs = compact.captured.slice(beforeRecovery).map(readCompactionEnvelope);
  for (const envelope of recoveryInputs) expect(envelope).not.toHaveProperty("active.laterRecordedResultCount");
  const restored = recoveryInputs.flatMap(envelope => envelope.newSources ?? []);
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
