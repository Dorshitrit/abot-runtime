import { expect, test, vi } from "vitest";
import type { ToolImplementation } from "../../capabilities/tool-types.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import type { ToolApprovalController, ToolApprovalDecision } from "../ports.js";
import { createRequestApprovalGate } from "../request/approval-wait/approval-gate.js";
import { runRequestRunner } from "../request/runner.js";
import { createRequestWorkerCapabilityProvider } from "../request/worker-capability-composition.js";
import { createApprovalRunnerFixture } from "./support/request-approval-runner-fixture.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./support/request-execution-scope.js";

const stoppedCode = "steering_superseded_before_external_execution";
const stale = {
  status: "settled",
  observedEffect: "none",
  outcome: "failed",
  outcomeFingerprint: null,
  exactResult: { code: stoppedCode },
};

function pending() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function fixture(options: { gated?: boolean; batch?: boolean } = {}) {
  const base = createApprovalRunnerFixture();
  const request = base.makeRequest();
  const onEvent = vi.fn();
  const beforeEffect = vi.fn(async () => {});
  const afterEffect = vi.fn(async () => {});
  const implementation = vi.fn<ToolImplementation>(async () => ({
    ok: true,
    content: "Observation",
    producedNewInformation: true,
  }));
  const registry = createConfiguredToolRegistry(undefined, [
    {
      definition: { name: "observe", routingCapability: "semantic_lookup" },
      normalInvocation: {
        version: 1,
        operations: [
          {
            operationId: "observe",
            summary: "Observe one value.",
            effect: "read_only",
            approval: "request_policy",
            input: {
              type: "object",
              additionalProperties: false,
              properties: {
                query: { type: "string", minLength: 1, maxLength: 100 },
              },
              required: ["query"],
            },
          },
        ],
      },
      implementation,
    },
  ]);
  const invoke = (query: string) => ({
    capabilityId: "observe",
    intent: "Observe.",
    controls: { query },
  });
  base.decide.mockResolvedValueOnce({
    steeringVersion: 0,
    decision: options.batch
      ? {
          action: "invoke_capabilities",
          invocations: [invoke("first"), invoke("second")],
        }
      : { action: "invoke_capability", ...invoke("first") },
  });
  const resources = new RequestToolResources();
  const requestToolApproval = vi.fn<
    ToolApprovalController["requestToolApproval"]
  >(async () => ({ approved: true }));
  const controller = { requestToolApproval };
  const scope = createTestRequestExecutionScopeWithCapabilities(
    {
      ...request,
      onEvent,
      toolApprovalController: controller,
      approvalGate: options.gated
        ? createRequestApprovalGate({
            resources,
            controller,
            signal: request.abortSignal,
            onEvent,
          })
        : undefined,
      effectPersistence: { beforeEffect, afterEffect },
    },
    (view) =>
      createRequestWorkerCapabilityProvider({
        request: view,
        executionPolicyAuthority: request.executionPolicy.authority,
        toolRegistryOverride: registry,
      }),
    { executionPolicy: request.executionPolicy },
  );
  const update = { steerId: "new", text: "Change the objective." };
  const steer = () => expect(base.requestSteering.append(update).ok).toBe(true);
  const settled = () => {
    expect(base.decide).toHaveBeenCalledTimes(2);
    const [nextRequest, next] = base.decide.mock.calls[1]!;
    expect(nextRequest.requestSteering!.snapshot().updates).toEqual([
      { ...update, sequence: 1 },
    ]);
    return next.head.state.capabilityExecutions;
  };
  return {
    requestToolApproval,
    implementation,
    resources,
    steer,
    onEvent,
    beforeEffect,
    afterEffect,
    settled,
    signal: request.abortSignal,
    run: () => runRequestRunner(scope, { durableApproval: true }),
  };
}

test.each([false, true])(
  "steering wakes a live approval and fences a late grant (gate=%s)",
  async (gated) => {
    const f = fixture({ gated });
    const work = pending();
    const waiting = pending();
    f.resources.work.trackUntil(work.promise);
    let grant!: (decision: ToolApprovalDecision) => void;
    f.requestToolApproval.mockImplementationOnce(
      (_request, options) =>
        new Promise((resolve, reject) => {
          grant = resolve;
          const signal = options!.abortSignal!;
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          waiting.release();
        }),
    );
    try {
      const running = f.run();
      await waiting.promise;
      f.steer();
      expect((await running).kind).toBe("completed");
      grant({ approved: true });
      await Promise.resolve();
      expect(f.signal.aborted).toBe(false);
      expect(
        f.requestToolApproval.mock.calls[0]![1]!.abortSignal!.aborted,
      ).toBe(true);
      expect(f.implementation).not.toHaveBeenCalled();
      expect(f.beforeEffect).not.toHaveBeenCalled();
      expect(f.settled()).toMatchObject([stale]);
      const [request] = f.requestToolApproval.mock.calls[0]!;
      expect(
        f.onEvent.mock.calls.filter(
          ([event]) => event === "tool.approval.rejected",
        ),
      ).toEqual([
        [
          "tool.approval.rejected",
          expect.objectContaining({
            approvalId: request.approvalId,
            executionId: "capability-execution-1",
            reason: expect.stringContaining(stoppedCode),
          }),
        ],
      ]);
      expect(
        f.onEvent.mock.calls.filter(([event]) => event === "tool.failed"),
      ).toEqual([
        ["tool.failed", expect.objectContaining({ error: stoppedCode })],
      ]);
    } finally {
      work.release();
      await f.resources.dispose();
    }
  },
);

test("a new steer after approval settles the admitted effect without starting the tool", async () => {
  const f = fixture();
  f.beforeEffect.mockImplementationOnce(async () => f.steer());
  expect((await f.run()).kind).toBe("completed");
  expect(f.requestToolApproval).toHaveBeenCalledOnce();
  expect(f.implementation).not.toHaveBeenCalled();
  expect(f.afterEffect).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      outcome: expect.objectContaining({
        status: "rejected",
        code: stoppedCode,
      }),
    }),
  );
  expect(f.settled()).toMatchObject([stale]);
});

test("steering during a batch preserves an in-flight result and fences the delayed sibling", async () => {
  const f = fixture({ batch: true });
  const started = pending();
  const release = pending();
  f.beforeEffect
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(release.promise);
  f.implementation.mockImplementationOnce(async () => {
    started.release();
    await release.promise;
    return {
      ok: true,
      content: "Settled observation.",
      producedNewInformation: true,
    };
  });
  const running = f.run();
  await started.promise;
  f.steer();
  release.release();
  expect((await running).kind).toBe("completed");
  expect(f.implementation).toHaveBeenCalledOnce();
  expect(f.implementation.mock.calls[0]![0]).toEqual({ query: "first" });
  expect(f.afterEffect).toHaveBeenCalledTimes(2);
  expect(f.settled()).toMatchObject([
    {
      outcome: "succeeded",
      exactResult: { result: { content: "Settled observation." } },
    },
    stale,
  ]);
});
