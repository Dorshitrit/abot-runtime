import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ToolPermissionMode } from "../../capabilities/tool-permission-mode.js";
import { SPARK_SESSION_ID } from "../../sessions/spark-session.js";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { FileAgentStateStore } from "../agents/file-store.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import type { RuntimeConfig } from "../ports.js";
import type { SchedulerService } from "../scheduler/contracts.js";
import { agentDefinition, commitAgentCommand } from "./support/agents-foundation-fixture.js";
import { schedulerGuardFixture } from "./support/scheduler-guard-fixture.js";

const services: SchedulerService[] = [];
const runtimeDirs: string[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  for (const dir of runtimeDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const callerSession = "requesting-chat";
const modes = ["ask", "full_access", "full_plus"] as const;
const matrix = modes.flatMap((caller, callerIndex) =>
  modes.map((saved, savedIndex) => ({ caller, saved, permitted: savedIndex <= callerIndex })),
);

async function fixture(caller: ToolPermissionMode, saved: ToolPermissionMode, sessionId = callerSession, runtimeDir?: string) {
  const f = await schedulerGuardFixture();
  services.push(f.service);
  const job = await f.service.update(f.job.id, { toolPermissionMode: saved });
  const module = createSchedulingToolModule(
    f.service, { runtimeId: job.environmentId, paths: { runtimeDir } } as RuntimeConfig, async () => {},
  );
  const registry = createConfiguredToolRegistry(undefined, [module]);
  const approve = vi.fn(async () => ({ approved: true }));
  const executor = createRegisteredToolNormalInvocationExecutor({
    registrations: registry.listNormalInvocations!(),
    toolRegistry: registry,
    requestId: "schedule-access",
    abortSignal: new AbortController().signal,
    toolPermissionMode: caller,
    sharedState: { currentSessionId: sessionId },
    nextApprovalId: () => "approval",
    toolApprovalController: { requestToolApproval: approve },
  });
  const prepare = (id: string, controls: Record<string, unknown>) => {
    const handle = executor.operations.find(entry => entry.operation.operationId === id)!.handle;
    return executor.prepare({ handle, controls });
  };
  const bind = async (action: string) => {
    const binding = await module.adapter!.executionBinding!({
      tool: "schedules", params: { action, jobId: job.id },
    }, { sessionId, toolPermissionMode: caller });
    return { toolPermissionMode: caller, executionIdentity: binding.identity };
  };
  return { ...f, job, module, prepare, bind, approve };
}

describe.each(["session", callerSession])("Schedule reads from %s", sessionId => {
  test.each(matrix)("$caller can discover and read a $saved schedule = $permitted", async ({ caller, saved, permitted }) => {
    const f = await fixture(caller, saved, sessionId);
    const run = await f.service.runNow(f.job.id);
    const listRuns = vi.spyOn(f.service, "listRuns");
    const previous = f.snapshot();
    const list = await f.prepare("list", {});
    if (list.status !== "prepared") throw new Error("list failed");
    const result = await list.execute();
    if (result.status !== "executed") throw new Error("list did not execute");
    const summary = {
      id: f.job.id, title: f.job.title, schedule: f.job.schedule, nextRunAt: f.job.nextRunAt,
      timeZone: f.job.timeZone, toolPermissionMode: saved, modelProfileId: f.job.modelProfileId,
      supportsReasoningBudget: false, agentMode: f.job.agentMode, state: f.job.state, revision: f.job.revision,
    };
    expect(JSON.parse(result.result.content)).toEqual({
      ...(caller === "full_plus" ? {} : {
        accessScope: expect.stringContaining(caller === "ask" ? "Ask" : "Full"),
      }),
      jobs: permitted ? [summary] : [], omittedCount: 0, nextCursor: null,
    });
    expect(f.approve).toHaveBeenCalledTimes(caller === "ask" ? 1 : 0);
    f.approve.mockClear();
    const get = await f.prepare("get", { jobId: f.job.id });
    if (!permitted) {
      expect(get.status).toBe("rejected");
      expect(f.approve).not.toHaveBeenCalled();
      expect(listRuns).not.toHaveBeenCalled();
      expect(f.snapshot()).toEqual(previous);
      return;
    }
    if (get.status !== "prepared") throw new Error("get failed");
    const response = await get.execute();
    if (response.status !== "executed") throw new Error("get did not execute");
    expect(JSON.parse(response.result.content)).toEqual({
      job: { ...summary, prompt: f.job.prompt },
      runs: [{
        id: run.id, jobId: run.jobId, jobRevision: run.jobRevision, scheduledAt: run.scheduledAt,
        timeZone: run.timeZone, toolPermissionMode: saved, trigger: run.trigger, status: run.status,
        ...(run.sessionId === sessionId ? { prompt: run.prompt } : {}),
      }],
    });
    expect(f.approve).toHaveBeenCalledTimes(caller === "ask" ? 1 : 0);
    expect(f.snapshot()).toEqual(previous);
    expect(f.start).not.toHaveBeenCalled();
  });
});

test.each(["ask", "full_access"] as const)("%s sees identical pages for hidden and absent schedules", async mode => {
  const f = await fixture(mode, "full_plus", "session");
  async function listContent() {
    const list = await f.prepare("list", {});
    if (list.status !== "prepared") throw new Error("list failed");
    const result = await list.execute();
    if (result.status !== "executed") throw new Error("list did not execute");
    return result.result.content;
  }
  const masked = await listContent();
  expect(JSON.parse(masked)).toEqual({
    accessScope: expect.stringMatching(/higher-access.*does not establish deletion/i),
    jobs: [], omittedCount: 0, nextCursor: null,
  });
  f.replaceSnapshot({ ...f.snapshot(), jobs: [] });
  expect(await listContent()).toBe(masked);
  f.replaceSnapshot({ ...f.snapshot(), jobs: [{ ...f.job, toolPermissionMode: mode }] });
  expect(JSON.parse(await listContent())).toMatchObject({
    accessScope: JSON.parse(masked).accessScope,
    jobs: [{ id: f.job.id }],
  });
});

test("a downgraded chat gets the same access hint for missing and hidden schedules", async () => {
  const f = await fixture("ask", "full_access", "session");
  expect(f.job.sessionId).toBe("session");
  for (const action of ["get", "cancel"]) {
    const hidden = await f.prepare(action, { jobId: f.job.id });
    expect(hidden).toMatchObject({
      status: "rejected", code: "schedule_job_not_found", message: expect.stringContaining("higher tool access"),
    });
    expect(await f.prepare(action, { jobId: "missing" })).toEqual(hidden);
  }
  expect(f.approve).not.toHaveBeenCalled();
  expect(await f.service.get(f.job.id)).toEqual(f.job);
});

test("filters higher tiers and other environments before computing counts and cursors", async () => {
  const f = await fixture("full_access", "full_plus");
  const state = f.snapshot();
  state.jobs.push(
    { ...f.job, id: "other-environment", environmentId: "elsewhere", toolPermissionMode: "ask" },
    { ...f.job, id: "visible", toolPermissionMode: "ask" },
  );
  f.replaceSnapshot(state);
  const sharedState = { currentSessionId: callerSession };
  const executionAuthority = await f.bind("list");
  const list = (cursor?: string) => f.module.implementation(
    { action: "list", limit: 1, cursor }, { sharedState, executionAuthority },
  );
  expect(JSON.parse((await list()).content)).toMatchObject({
    jobs: [{ id: "visible" }], nextCursor: null, omittedCount: 0,
  });
  for (const hiddenId of [f.job.id, "other-environment"]) {
    expect(await list(hiddenId)).toMatchObject({ ok: false, error: "schedule_cursor_not_found" });
    expect((await f.prepare("get", { jobId: hiddenId })).status).toBe("rejected");
    expect((await f.prepare("update", { jobId: hiddenId, title: "X" })).status).toBe("rejected");
  }
  expect(f.snapshot()).toEqual(state);
});

test("an approval cannot change a target upgraded during the wait", async () => {
  const f = await fixture("ask", "ask");
  const edit = await f.prepare("update", { jobId: f.job.id, title: "Wrong" });
  if (edit.status !== "prepared") throw new Error("edit failed");
  f.approve.mockImplementationOnce(async () => {
    await f.service.update(f.job.id, { toolPermissionMode: "full_plus" });
    return { approved: true };
  });
  expect(await edit.execute()).not.toMatchObject({ status: "executed", result: { ok: true } });
  expect(await f.service.get(f.job.id)).toMatchObject({ title: f.job.title, toolPermissionMode: "full_plus" });
});

test.each(["agent caller", "agent owner", "spark caller", "spark owner"])(
  "%s uses the same permission rule for request schedules",
  async scenario => {
    const runtimeDir = await mkdtemp(join(tmpdir(), "schedule-visibility-"));
    runtimeDirs.push(runtimeDir);
    const sessionId = scenario === "spark caller" ? SPARK_SESSION_ID : callerSession;
    const f = await fixture("full_plus", "full_plus", sessionId, runtimeDir);
    const owner = scenario === "spark owner" ? SPARK_SESSION_ID : f.job.sessionId;
    if (scenario.startsWith("agent")) {
      const store = new FileAgentStateStore(join(runtimeDir, "agents", "state.json"));
      const id = scenario === "agent caller" ? sessionId : owner;
      await commitAgentCommand(store, { kind: "register_agent", agentId: "agent-a", definition: agentDefinition() });
      await commitAgentCommand(store, { kind: "bind_session", agentId: "agent-a", sessionId: id, purpose: "Work" });
    }
    f.replaceSnapshot({ ...f.snapshot(), jobs: [{ ...f.job, sessionId: owner }] });
    const list = await f.prepare("list", {});
    if (list.status !== "prepared") throw new Error("list failed");
    const result = await list.execute();
    if (result.status !== "executed") throw new Error("list did not execute");
    expect(JSON.parse(result.result.content).jobs).toMatchObject([{ id: f.job.id }]);
    const run = await f.service.runNow(f.job.id);
    const get = await f.prepare("get", { jobId: f.job.id });
    if (get.status !== "prepared") throw new Error("get failed");
    const details = await get.execute();
    if (details.status !== "executed") throw new Error("get did not execute");
    const { job, runs } = JSON.parse(details.result.content);
    expect(job).toMatchObject({ id: f.job.id, prompt: f.job.prompt });
    expect(runs).toMatchObject([{ id: run.id, status: run.status }]);
    expect(runs[0]).not.toHaveProperty("prompt");
    expect(details.result.content).not.toMatch(/"sessionId"|"requestId"|"resultText"|"resultMessageId"/);
    const pause = await f.prepare("pause", { jobId: f.job.id });
    if (pause.status !== "prepared") throw new Error("pause failed");
    expect(await pause.execute()).toMatchObject({ status: "executed", result: { ok: true } });
    expect(await f.service.get(f.job.id)).toMatchObject({ state: "paused", sessionId: owner });
  },
);

test.each(["get", "pause"])("%s authority cannot be reused for another target or owner", async action => {
  const f = await fixture("full_plus", "full_plus");
  const executionAuthority = await f.bind(action);
  const original = { ...f.job, sessionId: "new-owner" };
  const other = { ...f.job, id: "other-job" };
  const state = { ...f.snapshot(), jobs: [original, other] };
  f.replaceSnapshot(state);
  const listRuns = vi.spyOn(f.service, "listRuns");
  for (const jobId of [original.id, other.id]) {
    const response = await f.module.implementation(
      { action, jobId }, { sharedState: { currentSessionId: callerSession }, executionAuthority },
    );
    expect(response).toMatchObject({ ok: false, error: "schedule_execution_identity_mismatch" });
  }
  expect(listRuns).not.toHaveBeenCalled();
  expect(f.snapshot()).toEqual(state);
});

test.each(["list", "create", "get", "update", "set_schedule_reasoning", "pause", "resume", "cancel", "run_now"])(
  "%s is bound to requester, authority, environment and action",
  async (action) => {
    const f = await fixture("full_access", "ask");
    const authority = await f.bind(action);
    const input = { action, jobId: f.job.id, title: "Overridden", toolPermissionMode: "full_plus" };
    const sharedState = { currentSessionId: callerSession };
    for (const context of [
      { sharedState: { currentSessionId: "third-party" }, executionAuthority: authority },
      { sharedState, executionAuthority: { ...authority, toolPermissionMode: "full_plus" as const } },
      { sharedState, executionAuthority: await f.bind(action === "list" ? "create" : "list") },
    ]) {
      expect(await f.module.implementation(input, context)).toMatchObject({
        ok: false, error: "schedule_execution_identity_mismatch",
      });
    }
    const other = createSchedulingToolModule(
      f.service, { runtimeId: "wrong-environment" } as RuntimeConfig, async () => {},
    );
    expect(await other.implementation(input, { sharedState, executionAuthority: authority })).toMatchObject({ ok: false });
    expect(await f.service.get(f.job.id)).toEqual(f.job);
  },
);

test.each(["list", "create", "get", "update", "set_schedule_reasoning", "pause", "resume", "cancel", "run_now"])(
  "%s without trusted authority cannot default to Full or take the mode from controls",
  async action => {
    const f = await fixture("ask", "ask");
    const result = await f.module.implementation(
      { action, jobId: f.job.id, title: "Injected", prompt: "Injected", scheduleKind: "timer", delayMs: 60_000, toolPermissionMode: "full_plus" },
      { sharedState: { currentSessionId: f.job.sessionId } },
    );
    expect(result).toMatchObject({ ok: false, error: "schedule_execution_authority_required" });
    expect(await f.service.list()).toEqual([f.job]);
  },
);
