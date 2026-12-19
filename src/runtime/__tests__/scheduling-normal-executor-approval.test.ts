import { afterEach, describe, expect, test, vi } from "vitest";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import type { RuntimeConfig, ToolApprovalController, ToolPermissionMode } from "../ports.js";
import type { SchedulerService } from "../scheduler/contracts.js";
import { schedulerGuardFixture } from "./support/scheduler-guard-fixture.js";

const services: SchedulerService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())); });
const modes = ["ask", "full_access", "full_plus"] as const;
const actions = ["update", "set_schedule_reasoning", "pause", "resume", "cancel", "run_now"] as const;
const matrix = modes.flatMap((mode, rank) => modes.flatMap((saved, targetRank) =>
  actions.map((action) => ({ mode, saved, action, permitted: rank >= targetRank })),
));

async function harness(
  mode: ToolPermissionMode,
  saved: ToolPermissionMode,
  action: typeof actions[number],
  sessionId: string,
  decision: "approve" | "deny" | "missing" = "approve",
) {
  const f = await schedulerGuardFixture();
  services.push(f.service);
  await f.service.update(f.job.id, { toolPermissionMode: saved });
  if (action === "resume") await f.service.pause(f.job.id);
  const before = f.snapshot();
  const method = action === "set_schedule_reasoning" ? "update" : action;
  const mutation = vi.spyOn(f.service, method === "run_now" ? "runNow" : method);
  const module = createSchedulingToolModule(f.service, { runtimeId: f.job.environmentId } as RuntimeConfig, async () => undefined);
  const registry = createConfiguredToolRegistry(undefined, [module]);
  const requestToolApproval = vi.fn<ToolApprovalController["requestToolApproval"]>(async () => ({ approved: decision === "approve" }));
  const executor = createRegisteredToolNormalInvocationExecutor({
    registrations: registry.listNormalInvocations!(), toolRegistry: registry,
    requestId: "schedule-approval", abortSignal: new AbortController().signal,
    toolPermissionMode: mode, sharedState: { currentSessionId: sessionId },
    nextApprovalId: () => "approval",
    ...(decision === "missing" ? {} : { toolApprovalController: { requestToolApproval } }),
  });
  const operation = executor.operations.find((candidate) => candidate.operation.operationId === action)!;
  const prepared = await executor.prepare({ handle: operation.handle,
    controls: {
      jobId: f.job.id,
      ...(action === "update" ? { title: "Changed" } : {}),
      ...(action === "set_schedule_reasoning" ? { reasoningMode: "inherit" } : {}),
    } });
  return { ...f, before, mutation, prepared, executor, requestToolApproval };
}

describe.each(["session", "other-chat"])("Schedule mutations from %s", sessionId => {
  test.each(matrix)("$mode request against $saved Job: $action", async ({ mode, saved, action, permitted }) => {
    const f = await harness(mode, saved, action, sessionId);
    expect(f.mutation).not.toHaveBeenCalled();
    if (!permitted) {
      expect(f.prepared.status).toBe("rejected");
      expect(f.requestToolApproval).not.toHaveBeenCalled();
      expect(f.snapshot()).toEqual(f.before);
      return;
    }
    if (f.prepared.status !== "prepared") throw new Error(JSON.stringify(f.prepared));
    expect(Boolean(f.prepared.approvalRequest)).toBe(mode === "ask");
    const result = await f.prepared.execute();
    if (result.status !== "executed") throw new Error(JSON.stringify(result));
    expect(result.result.ok).toBe(true);
    expect(f.requestToolApproval).toHaveBeenCalledTimes(mode === "ask" ? 1 : 0);
    expect(f.mutation).toHaveBeenCalledOnce();
    if (mode === "ask") expect(f.requestToolApproval.mock.calls[0]![0].meta).toMatchObject({
      scheduleJobId: f.job.id, scheduleToolPermissionMode: saved, scheduleAction: action,
    });
    const job = await f.service.get(f.job.id);
    expect(job).toMatchObject({ sessionId: f.job.sessionId, toolPermissionMode: saved, prompt: f.job.prompt });
    const receipt = JSON.parse(result.result.content);
    for (const key of ["sessionId", "requestId", "resultMessageId", "prompt", "resultText"])
      expect(receipt).not.toHaveProperty(key);
    if (action !== "run_now") expect(receipt).toMatchObject({
      id: job!.id, title: job!.title, revision: job!.revision,
      state: job!.state, schedule: job!.schedule, toolPermissionMode: saved,
    });
    if (action === "update") expect(job?.title).toBe("Changed");
    if (action === "pause") expect(job?.state).toBe("paused");
    if (action === "resume") expect(job?.state).toBe("active");
    if (action === "cancel") expect(job?.state).toBe("cancelled");
    if (action === "run_now") expect(receipt).toMatchObject({
      id: f.snapshot().runs[0].id, jobId: f.job.id, toolPermissionMode: saved, status: "pending",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  test.each(actions)("Ask %s has no effects without approval", async (action) => {
    for (const decision of ["deny", "missing"] as const) {
      const f = await harness("ask", "ask", action, sessionId, decision);
      if (f.prepared.status !== "prepared") throw new Error(JSON.stringify(f.prepared));
      expect(await f.prepared.execute()).toMatchObject({ status: "rejected",
        code: decision === "deny" ? "tool_approval_rejected" : "tool_approval_unavailable" });
      expect(f.mutation).not.toHaveBeenCalled();
      expect(f.snapshot()).toEqual(f.before);
      expect(f.start).not.toHaveBeenCalled();
    }
  });

  test.each(matrix.filter(({ mode, permitted }) => permitted && mode !== "ask"))
    ("$mode to $saved $action remains executable without an approval controller", async ({ mode, saved, action }) => {
      const f = await harness(mode, saved, action, sessionId, "missing");
      if (f.prepared.status !== "prepared") throw new Error(JSON.stringify(f.prepared));
      expect(await f.prepared.execute()).toMatchObject({ status: "executed", result: { ok: true } });
      expect(f.mutation).toHaveBeenCalledOnce();
    });

  test("restored preparation preserves the exact approval and target authority", async () => {
    const f = await harness("ask", "ask", "pause", sessionId);
    if (f.prepared.status !== "prepared") throw new Error(JSON.stringify(f.prepared));
    const restored = await f.executor.restore(f.prepared.snapshot);
    if (restored.status !== "prepared") throw new Error(JSON.stringify(restored));
    expect(restored.approvalRequest).toEqual(f.prepared.approvalRequest);
    expect(await restored.execute()).toMatchObject({ status: "executed", result: { ok: true } });
    expect(f.requestToolApproval).toHaveBeenCalledOnce();
    expect(f.mutation).toHaveBeenCalledOnce();
  });

  test("approval cannot authorize a target revision changed while waiting", async () => {
    const f = await harness("ask", "ask", "pause", sessionId);
    if (f.prepared.status !== "prepared") throw new Error(JSON.stringify(f.prepared));
    f.requestToolApproval.mockImplementationOnce(async () => {
      await f.service.update(f.job.id, { title: "New revision" });
      return { approved: true };
    });
    const result = await f.prepared.execute();
    expect(result).not.toMatchObject({ status: "executed", result: { ok: true } });
    expect(f.mutation).not.toHaveBeenCalled();
    expect((await f.service.get(f.job.id))?.state).toBe("active");
  });
});
