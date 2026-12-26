import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderContextOverflowError, PROVIDER_CONTEXT_OVERFLOW_REPORT_ONLY } from "../../model-gateway/protocol/provider-context-overflow.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createModelStepCompactionController } from "../context/model-step-compaction.js";
import type { SemanticCompactionSourceSlice } from "../context/semantic-compaction/chunking.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { projectSuperContinuation } from "../context/super-compaction/continuation-projection.js";
import { generateSuperCompactionCandidate } from "../context/super-compaction/run.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const facts = Array.from({ length: 12 }, (_, index) => `lot-${index}=${101 + index}`);
const continuationStep = "super.compact.continuation";
const tokens = (messages: unknown) => Buffer.byteLength(JSON.stringify(messages));

async function handoff(records: string[], window = 16_000, onInvoke?: (size: number) => void) {
  const batches: SemanticCompactionSourceSlice[][] = [];
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    expect(input.modelStep).toBe(continuationStep);
    expect(tokens(input.messages)).toBeLessThanOrEqual(window - 2_048 - 500);
    const message = (input.messages as readonly ChatMessage[]).find(item => item.role === "user")!;
    const { baseCapsule } = JSON.parse(message.content);
    const slices: SemanticCompactionSourceSlice[] = baseCapsule.sourceSlices ?? [baseCapsule.sourceSlice];
    onInvoke?.(slices.length);
    batches.push(slices);
    // The handoff can carry only facts visible now or supplied by the previous handoff.
    const incoming = slices.flatMap(slice => slice.content.match(/lot-\d+=\d+/g) ?? []);
    const text = [baseCapsule.previousContinuation?.content, ...incoming].filter(Boolean).join(", ");
    return { text, meta: {} };
  });
  const original = createCompactionRequest({
    requestId: "small-source-handoff", prompt: "Compare the observed lots.", invoke,
  });
  const config = projectSuperCompactionConfiguration(original, original.executionPolicy.authority);
  const policy = config.modelPolicy!;
  const request = deriveTestRequestExecutionScope(original, {
    ...config,
    modelPolicy: {
      ...policy,
      profiles: {
        ...policy.profiles,
        handoff: { ...policy.profiles!["compact-test-profile"]!, contextWindowTokens: window },
      },
      defaults: { ...policy.defaults, steps: { ...policy.defaults?.steps, [continuationStep]: "handoff" } },
    },
    modelGatewayClient: {
      ...original.modelGatewayClient,
      async countInputTokens(input) {
        const { profile, model } = resolveModelInvocation(input);
        return {
          inputTokens: tokens(input.messages), profileId: profile.id, provider: profile.provider,
          model, contextWindowTokens: profile.contextWindowTokens, source: "provider_input_token_count",
        };
      },
    },
  });
  const messages = records.map((content, index) => ({
    role: "tool" as const, toolCallId: `inspection-${index}`, toolName: "inspect", content,
  }));
  const controller = createModelStepCompactionController(request, {
    call: { roleId: "worker", callId: "worker-1", objective: request.prompt },
    sourceRevision: 1, consumer: "worker.decision", allowedConsumers: ["worker.decision"],
    projectContinuation: projectSuperContinuation,
  }, generateSuperCompactionCandidate);
  const prepared = await controller.getStages()[0]!.prepare(messages);
  if (prepared.kind !== "prepared") throw new Error("Expected a checkpoint");
  await prepared.preparation.commit();
  const projected = controller.project(messages);
  expect(projected).toHaveLength(1);
  const { coveredSources, continuation } = JSON.parse(projected[0]!.content);
  expect(continuation.text).toContain(facts.join(", "));
  expect(coveredSources).toHaveLength(messages.length);
  const seen = batches.flat();
  expect(seen).toHaveLength(messages.length);
  for (const [index, message] of messages.entries()) {
    const content = JSON.stringify(message);
    const totalBytes = Buffer.byteLength(content);
    const identity = { sourceRef: `tool-result:${message.toolCallId}`, sourceFingerprint: hash(content) };
    expect(seen[index]).toMatchObject({
      ...identity, content, sliceFingerprint: hash(content),
      range: { startByte: 0, endByteExclusive: totalBytes, totalBytes },
    });
    expect(coveredSources[index]).toMatchObject({ ...identity, digest: expect.stringContaining(content) });
    expect(request.contextCompactionStore!.materializeSource(identity.sourceRef, identity.sourceFingerprint))
      .toMatchObject({ ...identity, content });
  }
  return batches.length;
}

test("one and twelve retained sources need the same single handoff when all evidence fits", async () => {
  const single = await handoff([facts.join("\n")]);
  const separate = await handoff(facts);
  expect({ single, separate }).toEqual({ single: 1, separate: 1 });
});

test("a smaller continuation window splits the handoff while preserving ordered facts", async () => {
  const calls = await handoff(facts, 7_500);
  expect(calls).toBeGreaterThan(1);
  expect(calls).toBeLessThan(facts.length);
});

test("a provider input limit missed by the counter splits only the rejected group", async () => {
  const limit = facts.length / 2;
  const attempts: number[] = [];
  await handoff(facts, 16_000, size => {
    attempts.push(size);
    if (size > limit) {
      throw new ModelGatewayInvocationError("http", "provider error", { cause: new ProviderContextOverflowError() });
    }
  });
  expect(attempts[0]).toBe(facts.length);
  expect(attempts.slice(1).every(size => size <= limit)).toBe(true);
});

test.each([new Error("transport interrupted"), new ProviderContextOverflowError(PROVIDER_CONTEXT_OVERFLOW_REPORT_ONLY)])(
  "a non-recoverable provider error does not replay the handoff", async error => {
    const reject = vi.fn(() => { throw error; });
    await expect(handoff(facts, 16_000, reject)).rejects.toBe(error);
    expect(reject).toHaveBeenCalledTimes(1);
  },
);
