import { afterEach, expect, test, vi } from "vitest";
import { createLocalRuntimeOwner } from "../local-host/app-owner.js";
import type { LocalPendingToolApproval } from "../local-host/request-approval-contracts.js";
import { resetDebugLoggerConfig } from "../observability/debug-logger.js";
import * as preflight from "../request/approval-wait/preflight.js";
import * as capabilities from "../request/worker-capability-composition.js";
import { createApprovalRunnerFixture } from "./support/request-approval-runner-fixture.js";
import { runRequestRunner } from "../request/runner.js";
import { legacyPlannerApproval } from "./support/legacy-planner-approval.js";
import { makeOwnerControlPeer } from "./support/local-runtime-owner-peer.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";

// Replay the retired producer. Storage, preflight and cancellation stay live.
vi.mock("../request/runner.js", () => ({
  runRequestRunner: vi.fn(async () => ({
    kind: "awaiting_approval",
    continuation: structuredClone(legacyPlannerApproval),
  })),
}));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
  vi.restoreAllMocks();
  resetDebugLoggerConfig();
});

test("a persisted SUPER Planner wait rejects either decision before resume and remains cancellable", async () => {
  const base = await createSchedulerRuntimeFixture("supervisor-worker-v1");
  cleanup.push(() => base.dispose());
  await base.application.stop();
  const start = async () => {
    const owner = await createLocalRuntimeOwner(base.config, {
      models: { invoke: base.invoke, invokeRaw: base.invokeRaw },
    });
    cleanup.push(async () => {
      await owner.stop();
      await owner.whenIdle?.();
    });
    return owner;
  };
  const { peer } = makeOwnerControlPeer("historical-approval");
  const sessionId = "session";
  const requestId = legacyPlannerApproval.ledger.state.requestId;
  const initial = await start();
  expect(
    await initial.call(
      "request.run",
      [
        {
          type: "run_request",
          requestId,
          sessionId,
          text: "Original request",
          toolPermissionMode: "ask",
          agentMode: "reasoning",
          modelPreference: { profileId: "scheduled-model", scope: "all" },
        },
        { durableApprovals: true, approvalAvailable: true },
      ],
      peer,
    ),
  ).toMatchObject({ kind: "awaiting_approval" });
  await initial.stop();
  await initial.whenIdle?.();

  // Restore with the same capability as the archived request so a missing
  // adapter cannot explain the preflight failure.
  const action = createApprovalRunnerFixture();
  const provider = action.makeRequest().workerCapabilities.provider;
  const original = capabilities.createRequestWorkerCapabilityProvider;
  vi.spyOn(
    capabilities,
    "createRequestWorkerCapabilityProvider",
  ).mockImplementation((input) => ({
    ...original(input),
    getDescriptors: provider.getDescriptors,
    getAdapters: provider.getAdapters,
  }));
  const owner = await start();
  const pending = (await owner.call(
    "request.approvals",
    [sessionId],
    peer,
  )) as LocalPendingToolApproval[];
  expect(pending).toHaveLength(1);
  const approval = pending[0]!;
  if (!approval.wait) throw new Error("expected a durable approval");
  const validate = vi.spyOn(preflight, "validateApprovalResume");
  for (const approved of [true, false]) {
    const decision = {
      sessionId,
      requestId,
      approvalId: approval.request.approvalId,
      ...approval.wait,
      commandId: approved ? "approve" : "decline",
      approved,
    };
    expect(
      await owner.call("request.approval.decide", [decision], peer),
    ).toEqual({ accepted: false, reason: "approval_resume_unavailable" });
    await expect(validate.mock.results.at(-1)?.value).rejects.toThrow(
      "super_planner_approval_incompatible",
    );
    expect(await owner.call("request.approvals", [sessionId], peer)).toEqual(
      pending,
    );
  }
  expect(validate).toHaveBeenCalledTimes(2);
  expect(runRequestRunner).toHaveBeenCalledOnce();
  expect(action.restore).not.toHaveBeenCalled();
  expect(action.executed).not.toHaveBeenCalled();
  expect(action.performed).not.toHaveBeenCalled();
  expect(base.invoke).not.toHaveBeenCalled();
  expect(base.invokeRaw).not.toHaveBeenCalled();
  expect(
    await owner.call(
      "request.cancel",
      [
        requestId,
        sessionId,
        { ...approval.wait, commandId: "cancel-legacy-wait" },
      ],
      peer,
    ),
  ).toEqual({ accepted: true });
  expect(await owner.call("request.approvals", [sessionId], peer)).toEqual([]);
});
