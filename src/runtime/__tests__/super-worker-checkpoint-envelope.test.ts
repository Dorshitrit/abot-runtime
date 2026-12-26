import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionCheckpoint } from "../context/semantic-compaction/contracts.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { createPolicyModelStepCompactionController } from "../context/super-compaction/routing.js";
import { admitCompactedContext } from "../model/context-compaction-admission.js";
import { createModelContextAssessment } from "../model/model-context-assessment.js";
import { ModelOutputIncompleteError } from "../model/provider-completion.js";
import { resolveModelContextAdmission } from "../model/model-context-budget.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

type Coverage = { sourceRef: string; sourceFingerprint: string; digest: string };
beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

function fixture(outcome: "fits" | "repair" | "floor" | "stubborn" | "excerpt" | "truncatedRefold" | "changedCount" | "transport" | "covered", consumer: "worker.decision" | "capability.controls" = "worker.decision") {
  const receipts = Array.from({ length: 9 }, (_, i) => ({
    // Stay within the 256-character verbatim budget before testing the combined envelope.
    executionId: `result-${i}`,
    adapterResult: { payload: { content: `Source ${i} is read by a worker` },
      kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed", ok: true },
  }));
  const counts: number[] = [];
  const correctiveSources: string[] = [];
  const targetInstructions: string[] = [];
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async (input) => {
    const messages = input.messages as readonly ChatMessage[];
    if (input.modelStep === "super.compact.continuation") {
      return { text: "Current handoff. Evidence is partial.", meta: {} };
    }
    const data = JSON.parse(messages.find(message => message.role === "user")!.content);
    const source = (data.baseCapsule ?? data).sourceSlice;
    correctiveSources.push(source.sourceRef);
    targetInstructions.push(messages[0]!.content);
    if (outcome === "transport") throw new Error("test_transport_failed");
    if (outcome === "truncatedRefold")
      throw new ModelOutputIncompleteError({ outputLength: 60, providerCompletionReason: "length" }, input.modelStep);
    const text = input.modelStep === "super.compact.whole_source"
      ? JSON.stringify({ digest: "CONDENSED: observed fact", continuation: "Evidence is partial." })
      : "CONDENSED: observed fact";
    return { text, meta: {} };
  });
  const countInputTokens: NonNullable<ModelGatewayClient["countInputTokens"]> = async (input) => {
    const messages = input.messages as readonly ChatMessage[];
    const message = messages.find(m => m.content.startsWith('{"kind":"runtime_request_tool_results_v1"'));
    let inputTokens = 500;
    if (input.modelStep === consumer && message) {
      const carrier = JSON.parse(message.content);
      const covered: Coverage[] = carrier.semanticCheckpoint?.coveredSources ?? [];
      if (outcome === "covered") inputTokens = covered.some(s => s.digest === "Previously admitted evidence.") ? 29_539 : 26_000;
      else if (covered.length === 0 || carrier.results.length > 0) inputTokens = consumer === "capability.controls" ? 29_539 : 142_328;
      else if (covered.slice(1).every(s => s.digest.startsWith("Supplied source bytes:") && s.digest.endsWith("\n."))) {
        expect(covered[0]!.digest).toBe("Earlier observation.");
        expect(carrier.semanticCheckpoint.continuation.text).toContain(createSuperContinuation(".").nextStep);
        inputTokens = outcome === "floor" ? 28_000 : 25_956;
      }
      else if (outcome === "changedCount" && covered.some(s => s.digest.includes("CONDENSED"))) return undefined;
      else if (outcome === "fits" || (outcome === "repair" && covered.some(s => s.digest.includes("CONDENSED"))) ||
        ((outcome === "excerpt" || outcome === "truncatedRefold") &&
          covered.some(s => s.digest.includes("Source excerpt:") && s.digest.endsWith("[…]")))) inputTokens = 26_000;
      else inputTokens = consumer === "capability.controls" ? 27_781 : 28_987;
      counts.push(inputTokens);
      if (covered.length === 9) expect(carrier.semanticCheckpoint.coveredResults).toHaveLength(9);
    }
    const { profile, model } = resolveModelInvocation(input);
    return { inputTokens, profileId: profile.id, provider: profile.provider, model,
      contextWindowTokens: profile.contextWindowTokens, source: "provider_input_token_count" };
  };
  const base = createCompactionRequest({ requestId: "super-worker-envelope", prompt: "Build the incident brief.", invoke });
  const config = projectSuperCompactionConfiguration(base, base.executionPolicy.authority);
  const profileId = "compact-test-profile";
  const request = deriveTestRequestExecutionScope(base, {
    runnerConfig: { ...config.runnerConfig, context: { ...config.runnerConfig.context,
      outputReserveTokens: 4_096, safetyReserveTokens: 1_200, attachmentReserveTokens: 0 } },
    modelPolicy: { ...config.modelPolicy!, profiles: { ...config.modelPolicy!.profiles,
      [profileId]: { ...config.modelPolicy!.profiles![profileId]!, contextWindowTokens: consumer === "capability.controls" ? 32_000 : 32_768 } } },
    modelGatewayClient: { ...base.modelGatewayClient, countInputTokens },
  });
  const store = request.contextCompactionStore!;
  const scopeId = "worker:w:request-tool-results";
  const retained = (outcome === "covered" ? receipts : receipts.slice(0, 1)).map(result => {
    const content = JSON.stringify(result);
    return { sourceRef: result.executionId, content, sourceFingerprint: hash(content) };
  });
  store.registerSources(retained);
  const previous: SemanticCompactionCheckpoint = {
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: request.requestId, scopeId, callId: "w",
    currentRequestFingerprint: hash(request.prompt), objectiveFingerprint: hash(request.prompt), roleId: "worker",
    contextLane: "role_continuation", allowedConsumers: [consumer], sourceRevision: 1,
    sourceDigests: retained.map(({ sourceRef, sourceFingerprint }) => ({
      sourceRef, sourceFingerprint, digest: outcome === "covered" ? "Previously admitted evidence." : "Earlier observation.",
    })),
    continuation: createSuperContinuation("Earlier handoff."),
  };
  store.commit(previous);
  const controller = createPolicyModelStepCompactionController(request, {
    scopeId, call: { callId: "w", roleId: "worker", objective: request.prompt },
    consumer, allowedConsumers: [consumer], sourceRevision: 2,
  }, request.executionPolicy.authority);
  const messages = controller.project([
    { role: "system", content: "Keep the request and retained evidence in the consumer envelope." },
    { role: "user", content: request.prompt },
    { role: "user", content: JSON.stringify({ kind: "runtime_request_tool_results_v1", results: receipts }) },
  ]);
  const admission = resolveModelContextAdmission({ runnerConfig: request.runnerConfig, modelPolicy: request.modelPolicy,
    agentMode: request.agentMode, modelStep: consumer });
  const { assess } = createModelContextAssessment({ request, admission, assertCurrent() {},
    params: { modelStep: consumer, format: { type: "text" } } });
  return { counts, correctiveSources, targetInstructions, receipts, invoke, store, scopeId, previous, async run() {
    return admitCompactedContext({ messages, assessment: await assess(messages), controller, assess,
      assertCurrent() {}, assertNotAborted() {}, abortSignal: request.abortSignal,
      identity: { requestId: request.requestId, invocationId: "worker-checkpoint-envelope", modelStep: consumer,
        profileId, provider: "test", model: "compact-test-model" } });
  } };
}

test("repairs a reduced but oversized embedded nine-source checkpoint and retains its receipts and exact identities", async () => {
  const f = fixture("repair");
  const admitted = await f.run();
  expect(admitted.assessment.fits).toBe(true);
  expect(f.counts).toEqual(expect.arrayContaining([142_328, 28_987, 26_000]));
  expect(f.correctiveSources).toHaveLength(1);
  const digestLimit = Number(/at most (\d+) characters in digest/u.exec(f.targetInstructions[0]!)?.[1]);
  expect(digestLimit).toBeGreaterThan(0);
  expect(digestLimit).toBeLessThan(256);
  const checkpoint = f.store.get(f.scopeId)!;
  expect(checkpoint.sourceDigests.map(s => [s.sourceRef, s.sourceFingerprint])).toEqual(
    f.receipts.map(r => [r.executionId, hash(JSON.stringify(r))]));
  expect(checkpoint.sourceDigests[0]).toEqual(f.previous.sourceDigests[0]);
  expect(checkpoint.continuation.currentState).toContain("partial");
  for (const receipt of f.receipts) expect(f.store.materializeSource(receipt.executionId, hash(JSON.stringify(receipt)))?.content)
    .toBe(JSON.stringify(receipt));
});

test("an already fitting full envelope uses the initial handoff and zero corrective calls", async () => {
  const f = fixture("fits");
  expect((await f.run()).assessment.fits).toBe(true);
  expect(f.correctiveSources).toEqual([]);
  expect(f.invoke).toHaveBeenCalledTimes(1);
  const [input] = f.invoke.mock.calls[0]!;
  expect(input.modelStep).toBe("super.compact.continuation");
  const messages = input.messages as readonly ChatMessage[];
  const { baseCapsule } = JSON.parse(messages.find(message => message.role === "user")!.content);
  expect(baseCapsule.previousContinuation.content).toContain(f.previous.continuation.currentState);
  expect(baseCapsule.sourceSlices).toMatchObject(f.receipts.slice(1).map(receipt => ({
    sourceRef: receipt.executionId, sourceFingerprint: hash(JSON.stringify(receipt)),
  })));
});

test("remeasures a normal controls envelope after 29,539 falls to 27,781 above its hard cap", async () => {
  const f = fixture("repair", "capability.controls");
  const admitted = await f.run();
  expect(admitted.assessment.budget.availableInputTokens).toBe(26_704);
  expect(admitted.assessment.budget.measuredInputTokens).toBe(26_000);
  expect(f.counts).toEqual(expect.arrayContaining([29_539, 27_781, 26_000]));
  expect(f.correctiveSources).toHaveLength(1);
  for (const receipt of f.receipts) expect(f.store.materializeSource(receipt.executionId, hash(JSON.stringify(receipt)))?.content)
    .toBe(JSON.stringify(receipt));
});

test.each([["excerpt", 2], ["truncatedRefold", 1]] as const)("controls admits proven excerpts after %s on an oversized valid checkpoint", async (outcome, attempts) => {
  const f = fixture(outcome, "capability.controls");
  const admitted = await f.run();
  expect(admitted.assessment.budget.measuredInputTokens).toBe(26_000);
  expect(new Set(f.correctiveSources).size).toBe(attempts);
  const checkpoint = f.store.get(f.scopeId)!;
  expect(checkpoint.continuation.currentState).toBe("Current handoff. Evidence is partial.");
  expect(checkpoint.sourceDigests.some(s => s.digest.includes("Source excerpt:") && s.digest.endsWith("[…]"))).toBe(true);
  for (const [index, row] of checkpoint.sourceDigests.entries()) {
    expect(row.sourceRef).toBe(f.receipts[index]!.executionId);
    expect(f.store.materializeSource(row.sourceRef, row.sourceFingerprint)?.content).toBe(JSON.stringify(f.receipts[index]));
  }
});

test("remeasures verified originals when the full controls envelope is over budget with no newly uncovered source", async () => {
  const f = fixture("covered", "capability.controls");
  const admitted = await f.run();
  expect(f.counts).toContain(29_539);
  expect(admitted.assessment.budget.measuredInputTokens).toBe(26_000);
  expect(f.store.get(f.scopeId)!.sourceDigests.map(({ sourceRef, sourceFingerprint }) => [sourceRef, sourceFingerprint]))
    .toEqual(f.previous.sourceDigests.map(({ sourceRef, sourceFingerprint }) => [sourceRef, sourceFingerprint]));
});

test.each([["changedCount", "context_compaction_envelope_exceeds_available_input"], ["transport", "test_transport_failed"]] as const)(
  "does not replace a checkpoint after %s during a corrective fold", async (outcome, error) => {
    const f = fixture(outcome, "capability.controls");
    await expect(f.run()).rejects.toThrow(error);
    expect(f.store.get(f.scopeId)).toEqual(f.previous);
  },
);

test.each(["floor", "stubborn"] as const)("rejects an unadmittable %s envelope without replacing the previous checkpoint", async outcome => {
  const f = fixture(outcome);
  await expect(f.run()).rejects.toThrow("context_compaction_envelope_exceeds_available_input");
  expect(f.store.get(f.scopeId)).toEqual(f.previous);
  if (outcome === "floor") expect(f.invoke).not.toHaveBeenCalled();
  else for (const receipt of f.receipts)
    expect(f.correctiveSources.filter(ref => ref === receipt.executionId).length).toBeLessThanOrEqual(2);
});
