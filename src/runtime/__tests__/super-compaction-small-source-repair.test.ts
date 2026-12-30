import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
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

test("repairing the final retained source carries earlier facts from its shared handoff", async () => {
  const facts = ["lot-A=101", "lot-B=102", "lot-C=103"];
  const sources = facts.map((content, index) => ({
    sourceRef: `inspection-${index}`, content, sourceFingerprint: hash(content),
  }));
  const batches: string[][] = [];
  const repairs: { sourceRef: string; prior: string }[] = [];
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    const message = (input.messages as readonly ChatMessage[]).find(item => item.role === "user")!;
    const envelope = JSON.parse(message.content);
    const capsule = envelope.baseCapsule ?? envelope;
    expect(capsule.currentRequest).toBe(request.prompt);
    expect(capsule.assignment.preservationObjectiveRef).toBe("currentRequest");
    expect(capsule.assignment).not.toHaveProperty("preservationObjective");
    const prior: string = capsule.previousContinuation?.content ?? "";
    const slices: SemanticCompactionSourceSlice[] = capsule.sourceSlices ?? [capsule.sourceSlice];
    const observed: string[] = [prior, ...slices.map(slice => slice.content)].join(" ").match(/lot-\w=\d+/g) ?? [];
    const continuation = [...new Set(observed)].join(", ");
    if (input.modelStep === "super.compact.whole_source") {
      const { sourceRef, content } = slices[0]!;
      repairs.push({ sourceRef, prior });
      return { text: JSON.stringify({ digest: content, continuation }), meta: {} };
    }
    expect(input.modelStep).toBe("super.compact.continuation");
    batches.push(slices.map(slice => slice.sourceRef));
    // Only the handoff that contains the last observation is too verbose.
    const detail = observed.includes(facts[2]!) ? " Limit unverified.".repeat(40) : "";
    return { text: continuation + detail, meta: {} };
  });
  const original = createCompactionRequest({
    requestId: "small-source-repair", prompt: "Compare the observed lots.", invoke,
  });
  const request = deriveTestRequestExecutionScope(original,
    projectSuperCompactionConfiguration(original, original.executionPolicy.authority));
  const budget = { ...request.runnerConfig.context, contextWindowTokens: 16_000 };
  const available = budget.contextWindowTokens - budget.outputReserveTokens - budget.safetyReserveTokens;
  const fits: boolean[] = [];
  let fixedInput: string | undefined;
  const candidate = await generateSuperCompactionCandidate({
    request, scopeId: "worker:small-source-repair", sourceRevision: 1, sources,
    consumer: "worker.decision", preservationObjective: request.prompt,
    binding: {
      requestId: request.requestId, currentRequestFingerprint: hash(request.prompt),
      roleId: "worker", callId: "worker-1", objectiveFingerprint: hash(request.prompt),
      contextLane: "role_continuation", allowedConsumers: ["worker.decision"],
    },
    async assessCheckpointProjection(checkpoint) {
      const message = buildCheckpointMessage(checkpoint, { projectContinuation: projectSuperContinuation });
      const messages: ChatMessage[] = [{ role: "system", content: "" }, message];
      // One byte per token. Reserve 500 tokens above the first, minimal checkpoint.
      fixedInput ??= "p".repeat(available - Buffer.byteLength(JSON.stringify(messages)) - 500);
      messages[0] = { role: "system", content: fixedInput };
      const measuredInputTokens = Buffer.byteLength(JSON.stringify(messages));
      const result = assessRequestMessagesBudget({ messages, budget, measuredInputTokens });
      fits.push(result.fits);
      return result;
    },
  });
  expect(fits).toEqual([true, false, true]);
  expect(repairs).toHaveLength(1);
  expect(repairs[0]!.sourceRef).toBe(sources[2]!.sourceRef);
  expect(repairs[0]!.prior).toContain(facts[0]);
  expect(repairs[0]!.prior).toContain(facts[1]);
  expect(candidate.continuation.currentState).toBe(facts.join(", "));
  expect(batches).toEqual([sources.map(source => source.sourceRef)]);
});
