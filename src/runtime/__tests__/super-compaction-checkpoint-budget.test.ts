import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelGatewayClient } from "../ports.js";
import {
  assertValidSemanticCompactionCheckpoint,
  createSemanticCompactionSha256Fingerprint as hash,
} from "../context/semantic-compaction/contracts.js";
import type { SemanticCompactionGenerationParams } from "../context/semantic-compaction/generation-contracts.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { generateSuperCompactionCandidate } from "../context/super-compaction/run.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

import {
  captureRequestContextCompaction,
  restoreRequestContextCompaction,
} from "../context/semantic-compaction/snapshot.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { projectSuperContinuation } from "../context/super-compaction/continuation-projection.js";

// The fixture reserves 2,048 tokens for output and 500 for safety.
const availableInput = 16_000 - 2_048 - 500;

function fixture(
  finalCheckpointTokens: number,
  continuation = "Observed receipts retained; the original assignment remains open.",
  receiptCount = 12,
) {
  const checkpointCounts: number[] = [];
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async () => ({
    text: continuation,
    meta: {},
  }));
  const countInputTokens = vi.fn<
    NonNullable<ModelGatewayClient["countInputTokens"]>
  >(async (input) => {
    const messages = input.messages as readonly ChatMessage[];
    const envelope = JSON.parse(
      messages.find((message) => message.role === "user")!.content,
    );
    let inputTokens = 1_000;
    if (envelope.kind === "runtime_semantic_compaction_checkpoint_v2") {
      if (
        envelope.coveredSources.some(
          (source: { digest: string }) => source.digest,
        )
      )
        inputTokens = finalCheckpointTokens;
      checkpointCounts.push(inputTokens);
    }
    return {
      inputTokens,
      profileId: "compact-test-profile",
      provider: "ollama",
      model: "compact-test-model",
      contextWindowTokens: 16_000,
      source: "provider_input_token_count",
    };
  });
  const original = createCompactionRequest({
    requestId: "super-checkpoint-budget",
    prompt: "Preserve the observed tool receipts.",
    invoke,
  });
  const request = deriveTestRequestExecutionScope(original, {
    ...projectSuperCompactionConfiguration(
      original,
      original.executionPolicy.authority,
    ),
    // Use the supplied measurement unchanged, including the final checkpoint.
    modelGatewayClient: { ...original.modelGatewayClient, countInputTokens },
  });
  const sources = Array.from({ length: receiptCount }, (_, index) => {
    const content = `Receipt ${index}: check ${index} passed; full suite not run.`;
    return {
      sourceRef: `receipt-${index}`,
      sourceFingerprint: hash(content),
      content,
    };
  });
  const objective =
    "Preserve every observed receipt without claiming completion.";
  const params: SemanticCompactionGenerationParams = {
    request,
    scopeId: "role:worker:checkpoint-budget",
    sourceRevision: 1,
    preservationObjective: objective,
    binding: {
      requestId: request.requestId,
      currentRequestFingerprint: hash(request.prompt),
      roleId: "worker",
      callId: "worker-budget",
      objectiveFingerprint: hash(objective),
      contextLane: "role_continuation",
      allowedConsumers: ["worker.result"],
    },
    consumer: "worker.result",
    sources,
  };
  return { params, sources, invoke, checkpointCounts };
}

test("admits short retained receipts when writing targets exceed the consumer's available input", async () => {
  const f = fixture(4_000, undefined, 48);
  expect(1_000 + 1_000 + f.sources.length * 256).toBeGreaterThan(availableInput);
  const candidate = await generateSuperCompactionCandidate(f.params);

  expect(candidate.sourceDigests).toHaveLength(f.sources.length);
  for (const [index, source] of f.sources.entries()) {
    expect(candidate.sourceDigests[index]).toEqual({
      sourceRef: source.sourceRef,
      sourceFingerprint: source.sourceFingerprint,
      digest: `Retained source (verbatim):\n${source.content}\nEnd of retained source.`,
    });
  }
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(["super.compact.continuation"]);
  const messages = f.invoke.mock.calls[0]![0].messages as readonly ChatMessage[];
  const { baseCapsule } = JSON.parse(messages.find(message => message.role === "user")!.content);
  expect(baseCapsule.sourceSlices).toMatchObject(f.sources);
  expect(f.checkpointCounts).toEqual([1_000, 4_000]);
});

test("rejects a retained checkpoint one token over the consumer's available input", async () => {
  const f = fixture(availableInput + 1);

  await expect(generateSuperCompactionCandidate(f.params)).rejects.toThrow(
    "context_compaction_checkpoint_tokens_exceeded",
  );

  expect(f.invoke).toHaveBeenCalledTimes(1);
  // Even the smallest source-backed excerpt is too large.
  expect(f.checkpointCounts).toEqual([1_000, availableInput + 1, availableInput + 1]);
});

test.each([2_119, 4_096])(
  "preserves a %i-character RAW handoff through measured admission and serialized restore",
  async (length) => {
    const handoff =
      "Observed evidence; remaining work. "
        .repeat(length)
        .slice(0, length - 1) + ".";
    const f = fixture(availableInput, handoff);
    const candidate = await generateSuperCompactionCandidate(f.params);
    expect(candidate.continuation.currentState).toBe(handoff);
    expect(f.checkpointCounts).toEqual([1_000, availableInput]);
    expect(f.invoke).toHaveBeenCalledTimes(1);

    const store = f.params.request.contextCompactionStore!;
    store.commit(candidate);
    const snapshot = JSON.parse(
      JSON.stringify(captureRequestContextCompaction(store)),
    );
    const restored = restoreRequestContextCompaction(snapshot);
    expect(restored.get(candidate.scopeId)).toEqual(candidate);
    expect(restored.snapshot!().sources).toEqual(snapshot.sources);
    const project = (checkpoint: typeof candidate) =>
      buildCheckpointMessage(checkpoint, {
        projectContinuation: projectSuperContinuation,
      });
    expect(project(restored.get(candidate.scopeId)!)).toEqual(
      project(candidate),
    );
    expect(JSON.parse(project(candidate).content).continuation.text).toContain(
      handoff,
    );
  },
);

test("rejects an over-budget RAW handoff without committing or retrying", async () => {
  const f = fixture(availableInput + 1, "x".repeat(2_119));
  await expect(generateSuperCompactionCandidate(f.params)).rejects.toThrow(
    "context_compaction_checkpoint_tokens_exceeded",
  );
  expect(f.checkpointCounts).toEqual([1_000, availableInput + 1, availableInput + 1]);
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(
    f.params.request.contextCompactionStore!.get(f.params.scopeId),
  ).toBeUndefined();
});

test("keeps unmarked structured checkpoints bounded and restores legacy checkpoints unchanged", async () => {
  const f = fixture(1_200);
  const candidate = await generateSuperCompactionCandidate(f.params);
  const legacy = JSON.parse(JSON.stringify(candidate));
  delete legacy.continuation.format;
  const store = f.params.request.contextCompactionStore!;
  store.commit(legacy);
  const restored = restoreRequestContextCompaction(
    JSON.parse(JSON.stringify(store.snapshot!())),
  );
  expect(restored.get(legacy.scopeId)).toEqual(legacy);
  legacy.continuation.currentState = "x".repeat(2_119);
  expect(() => assertValidSemanticCompactionCheckpoint(legacy)).toThrow(
    "context_compaction_checkpoint_content_invalid",
  );
});
