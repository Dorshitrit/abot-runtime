import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createModelStepCompactionController } from "../context/model-step-compaction.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { generateSemanticCompactionCandidateBatched } from "../context/semantic-compaction/run.js";
import { createExecutionAgentCompactionController } from "../steps/execution-agent/compaction.js";
import type { ModelStepCompactionPreparationContext } from "../model/context-compaction-contracts.js";
import { readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";
import { createRootCompactionFixture } from "./support/root-compaction-fixture.js";
import { createAdmissionFixture } from "./support/compaction-admission-fixture.js";

const consumerSteps = ["execution.decision", "execution.response"] as const;
const childEvidence = (resultRef: string): ChatMessage => ({
  role: "user", content: JSON.stringify({ kind: "runtime_child_result", resultRef, summary: "Observed." }),
});

function fixture(maxSourcesPerBatch?: number, contextWindowTokens?: number) {
  const f = semanticContractFixture({ policy: "execution-agent-v1", maxSourcesPerBatch, contextWindowTokens });
  const controller = createModelStepCompactionController(f.params.request, {
    call: { callId: f.params.binding.callId, roleId: f.params.binding.roleId, objective: f.params.request.prompt },
    sourceRevision: 1, consumer: "execution.decision", allowedConsumers: consumerSteps,
    nextStepReserveTokens: 2_048, supportsProjectionRepair: true,
  });
  const original = [
    { role: "system" as const, content: "immutable instructions" },
    { role: "user" as const, content: f.params.request.prompt },
    { role: "user" as const, content: JSON.stringify({ kind: "runtime_semantic_compaction_checkpoint_v2", scopeId: "different-scope" }) },
  ];
  const descriptions = () => f.invoke.mock.calls.map(([input]) => {
    if (typeof input.format !== "object" || input.format.type !== "json_schema") throw new Error("expected_schema");
    return (input.format.schema as { description: string }).description;
  });
  return { ...f, controller, original, stage: controller.getStages()[0]!, descriptions };
}

test.each([
  { target: 12_000, available: 14_048, fixed: 10_400, allowance: 1_600 },
  { target: 10_000, available: 12_048, fixed: 11_274, allowance: 774 },
])("targets the marginal checkpoint cost, relaxing only the desired reserve at $fixed fixed tokens", async (budget) => {
  const f = fixture();
  const measure = vi.fn<NonNullable<ModelStepCompactionPreparationContext["measureCheckpointBudget"]>>(async () => ({
    targetInputTokens: budget.target, availableInputTokens: budget.available, fixedInputTokens: budget.fixed,
  }));
  const prepared = await f.stage.prepare([...f.original, childEvidence("child-1")], { measureCheckpointBudget: measure });
  expect(measure).toHaveBeenCalledExactlyOnceWith(f.original);
  expect(f.descriptions()).toEqual([expect.stringContaining(`fit ${budget.allowance} input tokens`)]);
  if (prepared.kind !== "prepared") throw new Error("expected_candidate");
  expect(prepared.preparation.coveredSourceCount).toBe(1);
  expect(captureRequestContextCompaction(f.store).checkpoints).toEqual([]);
  await prepared.preparation.commit();
  const [saved] = captureRequestContextCompaction(f.store).checkpoints;
  expect(saved?.sourceDigests[0]?.digest).toContain("observed=failed");
  expect(saved).not.toHaveProperty("checkpointTarget");
});

test("resolves one target for the final source set and keeps intermediate folds on the shared budget", async () => {
  const f = fixture(1);
  const measure = vi.fn(async () => ({ targetInputTokens: 10_000, availableInputTokens: 12_048, fixedInputTokens: 8_500 }));
  const prepared = await f.stage.prepare([...f.original, childEvidence("first"), childEvidence("second")], { measureCheckpointBudget: measure });
  expect(measure).toHaveBeenCalledExactlyOnceWith(f.original);
  // Intermediate folds have the full 16,000-token window minus 2,048 output and 500 safety tokens.
  expect(f.descriptions()).toEqual([expect.stringContaining("fit 13452 input tokens"), expect.stringContaining("fit 1500 input tokens")]);
  if (prepared.kind !== "prepared") throw new Error("expected_candidate");
  await prepared.preparation.commit();
  const previous = f.controller.project([...f.original, childEvidence("first"), childEvidence("second"), childEvidence("third")]);
  const next = await f.stage.prepare(previous, { measureCheckpointBudget: measure });
  expect(measure).toHaveBeenLastCalledWith(f.original);
  if (next.kind !== "prepared") throw new Error("expected_candidate");
  expect(next.preparation.coveredSourceCount).toBe(3);
  expect(captureRequestContextCompaction(f.store).checkpoints[0]?.sourceDigests).toHaveLength(2);
});

test("EA response authoring retains its shared allowance and never probes another step's envelope", async () => {
  const f = await createRootCompactionFixture("execution-agent-v1", { response: true });
  const controller = createExecutionAgentCompactionController(f.request, {
    call: f.call, head: f.head, steeringSnapshot: { version: 0, updates: [] },
    consumer: "execution.response", allowedConsumers: consumerSteps,
  });
  expect(controller.getStages()[0]!.nextStepReserveTokens).toBeUndefined();
  const prepared = await controller.getStages()[0]!.prepare([
    { role: "user", content: f.request.prompt }, childEvidence("child"),
  ]);
  expect(prepared.kind).toBe("prepared");
});

function decisionCapacityFixture(counts: number[], checkpointCounts: number[], window = 32_000) {
  const f = fixture(undefined, window);
  const h = createAdmissionFixture({ modelStep: "execution.decision", contextWindowTokens: window, counts });
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async (input) => {
    const result = await count(input);
    if (!result || input.modelStep !== "execution.decision") return result;
    return { ...result, inputTokens: checkpointCounts[f.captured.length - 1] ?? 1_000 };
  });
  const invokeDecision = () => h.invoker.invoke({
    modelStep: "execution.decision", messages: [...f.original, childEvidence("child")],
    timeoutReason: "test_timeout", contextCompaction: f.controller, accept: (text) => text,
  });
  return { f, h, invokeDecision };
}

test.each([
  { finalInput: 26_704, finalCheckpoint: 3_190, commits: true },
  { finalInput: 27_310, finalCheckpoint: 5_851, commits: false },
])("EA repairs an oversized decision checkpoint once, with final input $finalInput", async ({ finalInput, finalCheckpoint, commits }) => {
  const { h, f, invokeDecision } = decisionCapacityFixture(
    [31_911, 21_466, 28_226, finalInput, finalInput], [6_767, finalCheckpoint]);
  const invocation = invokeDecision();
  if (commits) {
    await expect(invocation).resolves.toBe("ok");
  } else {
    await expect(invocation).rejects.toMatchObject({
      message: "context_compaction_envelope_exceeds_available_input", modelStep: "execution.decision",
      inputBudget: { inputTokens: finalInput, availableInputTokens: 26_704, measurement: "measured" },
    });
  }
  expect(f.captured).toHaveLength(2);
  const feedback = f.captured[1]!.find(({ content }) => content.includes("Repair attempt: 1."))?.content;
  expect(feedback).toContain("6767 input tokens; its budget is 3190");
  expect(feedback).toContain("28226 tokens of 26704 available");
  expect(f.descriptions()).toEqual(Array(2).fill(expect.stringContaining("fit 3190 input tokens")));
  expect(h.invoke).toHaveBeenCalledTimes(commits ? 1 : 0);
  expect(captureRequestContextCompaction(f.store).checkpoints).toHaveLength(commits ? 1 : 0);
});

test("an over-target checkpoint that fits the actual decision at its hard limit needs no correction", async () => {
  const { f, invokeDecision } = decisionCapacityFixture([31_911, 21_466, 26_704, 26_704], [5_851]);
  await expect(invokeDecision()).resolves.toBe("ok");
  expect(f.captured).toHaveLength(1);
  expect(captureRequestContextCompaction(f.store).checkpoints).toHaveLength(1);
});

test("a fitting decision uses its original evidence without authoring a checkpoint", async () => {
  const { h, f, invokeDecision } = decisionCapacityFixture(
    [117_000, 110_000, 123_000, 118_000, 118_000], [13_000, 8_000], 128_000);
  await expect(invokeDecision()).resolves.toBe("ok");
  expect(f.captured).toHaveLength(0);
  expect(h.invoke).toHaveBeenCalledOnce();
  expect(captureRequestContextCompaction(f.store).checkpoints).toHaveLength(0);
});

test("an invalid response to the one capacity correction ends the invocation", async () => {
  const { h, f, invokeDecision } = decisionCapacityFixture([31_911, 21_466, 28_226], [6_767]);
  const invoke = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async (input) => {
    const response = await invoke(input);
    return f.captured.length === 2 ? { ...response, text: "{}" } : response;
  });
  await expect(invokeDecision()).rejects.toMatchObject({ modelStep: "context.compact", repairAttempts: 1 });
  expect(f.captured).toHaveLength(2);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(captureRequestContextCompaction(f.store).checkpoints).toHaveLength(0);
});

test("cancelling a decision while checking the actual candidate aborts the counter and prevents a repair", async () => {
  const { h, f, invokeDecision } = decisionCapacityFixture([31_911, 21_466, 28_226], [6_767]);
  const count = h.countInputTokens.getMockImplementation()!;
  const reason = new Error("request_cancelled");
  h.countInputTokens.mockImplementation(async (input) => {
    if (h.countInputTokens.mock.calls.length === 3) {
      h.abort.abort(reason);
      expect(input.abortSignal.aborted).toBe(true);
    }
    return count(input);
  });
  await expect(invokeDecision()).rejects.toBe(reason);
  expect(f.captured).toHaveLength(1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(captureRequestContextCompaction(f.store).checkpoints).toHaveLength(0);
});

test("only the last byte slice can spend the complete checkpoint's capacity correction", async () => {
  const f = semanticContractFixture({ policy: "execution-agent-v1", sliced: true });
  const check = vi.fn(async () => {
    const { range } = readCompactionEnvelope(f.captured.at(-1)!).sourceSlice!;
    expect(range.endByteExclusive).toBe(range.totalBytes);
    return undefined;
  });
  await generateSemanticCompactionCandidateBatched({ ...f.params,
    measureCheckpointTarget: async () => 774, checkCheckpointCapacity: check });
  expect(f.captured.length).toBeGreaterThan(1);
  expect(check).toHaveBeenCalledOnce();
});
