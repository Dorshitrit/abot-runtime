import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { admitCompactedContext } from "../model/context-compaction-admission.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  ADMISSION_MESSAGES, createAdmissionController, createAdmissionFixture, createAdmissionStage,
} from "./support/compaction-admission-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const modelStep = "execution.file_payload.raw";
function fixture(counts: readonly number[], estimatorOnly = false) {
  const h = createAdmissionFixture({ modelStep, counts, estimatorOnly });
  const active = createAdmissionStage("active_request", "provisional active checkpoint");
  const controller = createAdmissionController([active]);
  return { ...h, active, controller };
}

test.each(["execution.file_payload.raw", "worker.decision", "tool_payload.raw"] as const)(
  "%s admits the original measured input above the reference-pruning trigger without preparing a checkpoint", async step => {
    const f = createAdmissionFixture({ modelStep: step, counts: [25_949] });
    const active = createAdmissionStage("active_request", "provisional checkpoint");
    active.prepare.mockRejectedValue(new Error("invalid_context_compaction_output"));
    await expect(f.run(createAdmissionController([active]))).resolves.toBe("ok");
    expect(f.invoke.mock.calls[0]![0].messages).toEqual(f.countInputTokens.mock.calls[0]![0].messages);
    expect(f.countInputTokens).toHaveBeenCalledOnce();
    expect(active.prepare).not.toHaveBeenCalled();
    expect(active.commit).not.toHaveBeenCalled();
    expect(f.events.filter(([name]) => name.startsWith("context.compaction."))).toEqual([]);
  },
);

test("fits exactly at the measured limit and needs an owner reduction one token over", async () => {
  const fitting = fixture([26_704]);
  await expect(fitting.run(fitting.controller)).resolves.toBe("ok");
  expect(fitting.active.prepare).not.toHaveBeenCalled();
  const oversized = fixture([26_705, 26_705]);
  await expect(oversized.run(oversized.controller)).rejects.toThrow("context_compaction_projection_not_reduced");
  expect(oversized.active.commit).not.toHaveBeenCalled();
  expect(oversized.invoke).not.toHaveBeenCalled();
});

test("model output errors stay terminal when the original input exceeds the hard limit", async () => {
  const f = fixture([27_000]);
  const failure = new Error("invalid_context_compaction_output");
  f.active.prepare.mockRejectedValue(failure);
  await expect(f.run(f.controller)).rejects.toBe(failure);
  expect(f.active.commit).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

test.each(["estimate", "mixed"] as const)("compares like-for-like counts only (%s)", async (method) => {
  const f = fixture([27_000], method === "estimate");
  const original: ChatMessage[] = [{ role: "user", content: "x".repeat(48_000) }];
  f.controller.project.mockReturnValue(original);
  if (method === "mixed") {
    const count = f.countInputTokens.getMockImplementation()!;
    f.countInputTokens.mockImplementationOnce(count).mockResolvedValueOnce(undefined);
    await expect(f.run(f.controller)).rejects.toThrow("context_compaction_projection_not_reduced");
    expect(f.invoke).not.toHaveBeenCalled();
  } else {
    await expect(f.run(f.controller)).resolves.toBe("ok");
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(f.invoke.mock.calls[0]![0].messages).toEqual(original);
  }
  expect(f.active.commit).not.toHaveBeenCalled();
});

test.each(["cancel", "steer"] as const)("observes %s during the fitting original count before dispatch", async (action) => {
  const f = fixture([25_949]);
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementationOnce(async (...args) => {
    const result = await count(...args);
    if (action === "cancel") f.abort.abort(new Error("request_cancelled"));
    else f.steering.append({ steerId: "one", text: "a new objective" });
    return result;
  });
  await expect(f.run(f.controller, 0))
    .rejects.toThrow(action === "cancel" ? "request_cancelled" : "model_step_steering_superseded");
  expect(f.active.commit).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

test.each(["command", "providerOverflow"] as const)("keeps mandatory %s compaction strict", async (trigger) => {
  const f = fixture([]);
  const assessment = (measuredInputTokens: number) => assessRequestMessagesBudget({
    messages: ADMISSION_MESSAGES, measuredInputTokens,
    budget: { contextWindowTokens: 32_000, outputReserveTokens: 4096, safetyReserveTokens: 1200, attachmentReserveTokens: 100 },
  });
  const triggerOptions = trigger === "command" ? { triggerReason: "user_command" as const } : {
    providerOverflowRepair: { reason: "provider_context_overflow" as const, originalInputTokens: 25_949,
      candidateInputTokens: 25_949, targetInputTokens: 20_000 },
  };
  await expect(admitCompactedContext({
    messages: ADMISSION_MESSAGES, assessment: assessment(25_949), assess: async () => assessment(26_998),
    controller: f.controller, ...triggerOptions, abortSignal: f.abort.signal,
    assertCurrent: () => f.abort.signal.throwIfAborted(), assertNotAborted: () => f.abort.signal.throwIfAborted(),
    identity: { requestId: "raw", invocationId: "raw:1", modelStep, profileId: "test", provider: "test", model: "test" },
  })).rejects.toThrow("context_compaction_projection_not_reduced");
  expect(f.active.commit).not.toHaveBeenCalled();
});
