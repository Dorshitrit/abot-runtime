import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { MODEL_STEPS } from "../../shared/model-steps.js";
import type { ModelGatewayClient } from "../ports.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { WorkerCapabilityDescriptor } from "../orchestration/worker-capabilities/index.js";
import { WORKER_SELECTION_INSTRUCTION } from "../steps/worker-decision/evidence-stage-instructions.js";
import {
  createWorkerControlsFixture, STAGED_CAPABILITY, STAGED_GUIDANCE, selectionReply,
} from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const selection = {
  action: "invoke_capability", capabilityId: STAGED_CAPABILITY.capabilityId,
  intent: "Observe the requested items.",
};
const runtimeSelection = { ...selection, operationObjective: "Find five runtime items." };
const ordinaryCapability: WorkerCapabilityDescriptor = {
  ...STAGED_CAPABILITY, capabilityId: "fixture.ordinary",
  controls: {
    type: "object", additionalProperties: false,
    properties: { ordinarySourceKey: { type: "string", minLength: 1, maxLength: 80 } },
    required: ["ordinarySourceKey"],
  },
};

function controlsReply(controls: object) {
  return { text: JSON.stringify({ decision: { action: "invoke_capability", controls } }), meta: {} };
}

test("a Worker only gets controls and guidance for the selected capability", async () => {
  const f = await createWorkerControlsFixture([STAGED_CAPABILITY, ordinaryCapability], undefined, 32_768);
  const controls = { query: "runtime research", maxItems: 5 };
  const operationObjective = "Find up to five items about runtime research.";
  f.invoke.mockImplementation(async (input) => {
    const messages = input.messages as readonly ChatMessage[];
    if (input.modelStep === MODEL_STEPS.WORKER_DECISION) {
      expect(input.format).toMatchObject({ name: "worker_evidence_and_selection" });
      const system = messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n");
      expect(system.split(WORKER_SELECTION_INSTRUCTION)).toHaveLength(2);
      expect(JSON.stringify(messages)).not.toContain(STAGED_GUIDANCE);
      expect(JSON.stringify(input.format)).not.toContain("ordinarySourceKey");
      expect(f.guidance).not.toHaveBeenCalled();
      return selectionReply({ ...selection, operationObjective });
    }
    expect(input.modelStep).toBe(MODEL_STEPS.CAPABILITY_CONTROLS);
    const guidanceMessages = messages.filter(({ content }) => content.includes(STAGED_GUIDANCE));
    expect(JSON.stringify(messages)).not.toContain(WORKER_SELECTION_INSTRUCTION);
    expect(JSON.stringify(messages)).toContain(operationObjective);
    expect(guidanceMessages).toHaveLength(1);
    expect(guidanceMessages[0]!.role).toBe("system");
    expect(guidanceMessages[0]!.content.split(STAGED_GUIDANCE)).toHaveLength(2);
    expect(JSON.stringify(input.messages)).toContain(STAGED_CAPABILITY.capabilityId);
    expect(JSON.stringify(input.messages)).not.toContain(`Separate guidance for ${ordinaryCapability.capabilityId}.`);
    expect(JSON.stringify(input.format)).not.toContain("ordinarySourceKey");
    return controlsReply(controls);
  });
  const worker = await f.openWorker();
  const decision = await worker.decide();
  expect(decision).toEqual({ ...selection, controls });
  if (decision.action !== "invoke_capability") throw new Error("expected_invocation");
  await worker.binding.execute(decision);
  expect(f.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ controls }));
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.guidance).toHaveBeenCalledExactlyOnceWith(STAGED_CAPABILITY.capabilityId);
});

test("a Worker can use the first result to finish its objective with a second operation", async () => {
  const f = await createWorkerControlsFixture(undefined, undefined, 32_768);
  const firstResult = "The remaining collection is catalog-B.";
  f.execute.mockResolvedValueOnce({ outcome: "succeeded", summary: firstResult });
  f.invoke
    .mockImplementationOnce(async input => workerFusedReply(input, { ...selection, operationObjective: "Search catalog-A." }))
    .mockResolvedValueOnce(controlsReply({ query: "catalog-A" }))
    .mockImplementationOnce(async input => {
      expect(JSON.stringify(input.messages)).toContain(firstResult);
      return workerFusedReply(input, { ...selection, operationObjective: "Search catalog-B." },
        "First collection checked.", "Check the remaining collection.");
    })
    .mockImplementationOnce(async input => {
      expect(input.modelStep).toBe(MODEL_STEPS.CAPABILITY_CONTROLS);
      expect(JSON.stringify(input.messages)).toContain(firstResult);
      expect(JSON.stringify(input.messages)).toContain("Search catalog-B.");
      expect(JSON.stringify(input.messages)).not.toContain("Search catalog-A.");
      return controlsReply({ query: "catalog-B" });
    })
    .mockImplementationOnce(async input =>
      workerFusedReply(input, { action: "return_result" }, "Both collections checked."));

  const result = await f.invokeWorker();
  expect(result.execution.outcome).toBe("completed");
  expect(f.execute.mock.calls.map(([call]) => call.controls)).toEqual([
    { query: "catalog-A" }, { query: "catalog-B" },
  ]);
  expect(f.invoke).toHaveBeenCalledTimes(5);
});

test.each([{ query: null, maxItems: null }, {}])("optional controls %j remain omitted for adapter-owned defaults", async (controls) => {
  const f = await createWorkerControlsFixture();
  f.invoke.mockResolvedValueOnce(selectionReply({ ...selection, operationObjective: "List items using the default count." }))
    .mockResolvedValueOnce(controlsReply(controls));
  f.execute.mockImplementation(async ({ controls: accepted }) => ({
    outcome: "succeeded",
    summary: `Adapter default count: ${accepted.maxItems ?? 12}`,
  }));
  const worker = await f.openWorker();
  const decision = await worker.decide();
  expect(decision).toEqual({ ...selection, controls: {} });
  if (decision.action !== "invoke_capability") throw new Error("expected_invocation");
  await worker.binding.execute(decision);
  expect(f.execute.mock.calls[0]![0].controls).toEqual({});
  expect(f.ledger.current().state.capabilityExecutions[0]?.exactResult).toMatchObject({
    payload: { content: "Adapter default count: 12" },
  });
  expect(f.invoke).toHaveBeenCalledTimes(2);
});

test("an accepted fused refusal returns to the caller without executing", async () => {
  const f = await createWorkerControlsFixture();
  f.invoke.mockResolvedValue(selectionReply({ action: "return_failure", reason: "The assigned source is unavailable." }));
  const result = await f.invokeWorker();
  expect(result.execution).toMatchObject({ outcome: "failed", summary: "The assigned source is unavailable." });
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.ledger.current().state.capabilityExecutions).toEqual([]);
  expect(f.invoke).toHaveBeenCalledTimes(1);
});

test("unselected capabilities do not disclose their guidance or trigger a second lookup", async () => {
  const f = await createWorkerControlsFixture([STAGED_CAPABILITY, ordinaryCapability], undefined, 32_768);
  const ordinarySelection = { ...selection, capabilityId: ordinaryCapability.capabilityId };
  const controls = { ordinarySourceKey: "catalog-B" };
  f.invoke.mockImplementation(async (input) => {
    if (input.modelStep === MODEL_STEPS.WORKER_DECISION) {
      expect(input.format).toMatchObject({ name: "worker_evidence_and_selection" });
      expect(JSON.stringify(input.messages)).not.toContain(STAGED_GUIDANCE);
      expect(JSON.stringify(input.messages)).not.toContain(`Separate guidance for ${ordinaryCapability.capabilityId}.`);
      return selectionReply({ ...ordinarySelection, operationObjective: "Read the catalog-B collection." });
    }
    expect(input.modelStep).toBe(MODEL_STEPS.CAPABILITY_CONTROLS);
    expect(JSON.stringify(input.messages)).not.toContain(STAGED_GUIDANCE);
    expect(JSON.stringify(input.messages)).toContain(`Separate guidance for ${ordinaryCapability.capabilityId}.`);
    return { text: JSON.stringify({ decision: { action: "invoke_capability", controls } }), meta: {} };
  });
  const worker = await f.openWorker();
  await expect(worker.decide()).resolves.toEqual({ ...ordinarySelection, controls });
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual([
    MODEL_STEPS.WORKER_DECISION, MODEL_STEPS.CAPABILITY_CONTROLS,
  ]);
  expect(f.guidance.mock.calls.map(([capabilityId]) => capabilityId)).toEqual([
    ordinaryCapability.capabilityId,
  ]);
});

test("invalid controls use structured repair before any execution", async () => {
  const f = await createWorkerControlsFixture(undefined, undefined, 32_768);
  f.invoke.mockResolvedValueOnce(selectionReply(runtimeSelection))
    .mockResolvedValueOnce(controlsReply({ query: "runtime", maxItems: 99 }))
    .mockImplementationOnce(async (input) => {
      expect(input.modelStep).toBe(MODEL_STEPS.CAPABILITY_CONTROLS);
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.ledger.current().state.capabilityExecutions).toEqual([]);
      return controlsReply({ query: "runtime", maxItems: 5 });
    });
  const worker = await f.openWorker();
  await expect(worker.decide()).resolves.toEqual({ ...selection, controls: { query: "runtime", maxItems: 5 } });
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual([
    MODEL_STEPS.WORKER_DECISION, MODEL_STEPS.CAPABILITY_CONTROLS, MODEL_STEPS.CAPABILITY_CONTROLS,
  ]);
  expect(f.execute).not.toHaveBeenCalled();
});

test("steering received during controls selection discards controls before execution", async () => {
  const f = await createWorkerControlsFixture();
  f.invoke.mockResolvedValueOnce(selectionReply(runtimeSelection)).mockImplementationOnce(async (input) => {
    expect(input.modelStep).toBe(MODEL_STEPS.CAPABILITY_CONTROLS);
    f.steering.append({ steerId: "changed-assignment", text: "Stop this observation." });
    return controlsReply({ query: "runtime", maxItems: 5 });
  });
  const result = await f.invokeWorker();
  expect(result.execution).toMatchObject({ outcome: "yielded", steeringVersion: 1 });
  expect(f.ledger.current().state.activeCallId).toBe("call-1");
  expect(f.ledger.current().state.capabilityExecutions).toEqual([]);
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.invoke).toHaveBeenCalledTimes(2);
});

test("guidance stays out of the selection budget before any controls are chosen", async () => {
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async (input) => {
    const invocation = resolveModelInvocation(input);
    const prematureGuidance = input.modelStep === MODEL_STEPS.WORKER_DECISION && JSON.stringify(input.messages).includes(STAGED_GUIDANCE);
    return { inputTokens: prematureGuidance ? 9_000 : 1_000, source: "provider_input_token_count",
      profileId: invocation.profile.id, provider: invocation.profile.provider, model: invocation.model,
      contextWindowTokens: invocation.profile.contextWindowTokens };
  });
  const f = await createWorkerControlsFixture(undefined, countInputTokens);
  const controls = { query: "runtime", maxItems: 5 };
  f.invoke.mockImplementation(async (input) => {
    if (input.modelStep === MODEL_STEPS.WORKER_DECISION) {
      expect(input.format).toMatchObject({ name: "worker_evidence_and_selection" });
      expect(JSON.stringify(input.messages)).not.toContain(STAGED_GUIDANCE);
      return selectionReply(runtimeSelection);
    }
    expect(input.modelStep).toBe(MODEL_STEPS.CAPABILITY_CONTROLS);
    return { text: JSON.stringify({ decision: { action: "invoke_capability", controls } }), meta: {} };
  });
  const worker = await f.openWorker();
  await expect(worker.decide()).resolves.toEqual({ ...selection, controls });
  expect(countInputTokens.mock.calls.some(([input]) => typeof input.format === "object" &&
    input.format?.name === "worker_evidence_and_selection")).toBe(true);
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual([
    MODEL_STEPS.WORKER_DECISION, MODEL_STEPS.CAPABILITY_CONTROLS,
  ]);
  expect(f.execute).not.toHaveBeenCalled();
});
