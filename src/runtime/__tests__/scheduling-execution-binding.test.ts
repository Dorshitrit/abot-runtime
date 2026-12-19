import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import type { ToolPermissionMode } from "../../capabilities/tool-permission-mode.js";
import type { ToolExecutionContext } from "../../capabilities/tool-types.js";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import type { RuntimeConfig } from "../ports.js";
import type { SchedulerJob, SchedulerService } from "../scheduler/contracts.js";

const actions = ["update", "pause", "resume", "cancel", "run_now"] as const;
const targets = ["get", ...actions] as const;
function fixture(permission: ToolPermissionMode = "full_access") {
  const job: SchedulerJob = {
    id: "job", sessionId: "session", environmentId: "test", revision: 3,
    title: "Private schedule", prompt: "PRIVATE TASK", modelProfileId: "model", agentMode: "fast",
    toolPermissionMode: permission, timeZone: "UTC", schedule: { kind: "interval", everyMs: 60000, anchorAt: "2026-10-26T10:00:00Z" },
    state: "active", createdAt: "2026-10-26T09:00:00Z", updatedAt: "2026-10-26T09:00:00Z", nextRunAt: "2026-10-26T10:00:00Z",
  };
  const service = {
    get: vi.fn(async () => structuredClone(job)), list: vi.fn(async () => [job]),
    listRuns: vi.fn(async () => []), update: vi.fn(async () => job),
    pause: vi.fn(async () => job), resume: vi.fn(async () => job), cancel: vi.fn(async () => job),
    runNow: vi.fn(async () => ({ id: "run", status: "pending" })),
  };
  const module = createSchedulingToolModule(service as unknown as SchedulerService, { runtimeId: job.environmentId } as RuntimeConfig, async () => undefined);
  const bind = (action: string, toolPermissionMode: ToolPermissionMode = "full_access", sessionId = "session") =>
    module.adapter!.executionBinding!({ tool: "schedules", params: { action, jobId: job.id } }, { toolPermissionMode, sessionId });
  const mutations = () => [service.update, service.pause, service.resume, service.cancel, service.runNow];
  return { job, service, module, bind, mutations };
}

describe("saved schedule approvals", () => {
  const savedIdentity = (...fields: (string | number)[]) =>
    createHash("sha256").update(JSON.stringify(["schedules", ...fields])).digest("hex");

  test.each(["list", "create"])("%s retains the saved request identity", async action => {
    const f = fixture("ask");
    expect((await f.bind(action, "ask")).identity).toBe(savedIdentity("session", action, "test", "ask"));
  });

  test.each(actions)("%s retains the saved owner and revision identity", async action => {
    const f = fixture("ask");
    const saved = savedIdentity("session", "job", 3, action, "ask", "ask");
    expect((await f.bind(action, "ask")).identity).toBe(saved);
  });

  test("cross-chat edits retain the approved caller and still target the original owner", async () => {
    const f = fixture("ask");
    const saved = savedIdentity("session", "job", 3, "update", "ask", "ask", "test", "other");
    expect((await f.bind("update", "ask", "other")).identity).toBe(saved);
    const result = await f.module.implementation({ action: "update", jobId: "job", title: "New title" }, {
      sharedState: { currentSessionId: "other" },
      executionAuthority: { toolPermissionMode: "ask", executionIdentity: saved },
    });
    expect(result.ok).toBe(true);
    expect(f.service.update).toHaveBeenCalledWith("job", { title: "New title" }, {
      sessionId: "session", expectedRevision: 3,
    });
  });

  test("old untargeted get cannot reveal a job or its history", async () => {
    const f = fixture("ask");
    const result = await f.module.implementation({ action: "get", jobId: "job" }, {
      sharedState: { currentSessionId: "session" },
      executionAuthority: { toolPermissionMode: "ask", executionIdentity: savedIdentity("session", "get") },
    });
    expect(result).toMatchObject({ ok: false, error: "schedule_execution_identity_mismatch" });
    expect(f.service.listRuns).not.toHaveBeenCalled();
  });

  test("an owner's saved approval cannot override a lower caller permission", async () => {
    const f = fixture("full_plus");
    const saved = savedIdentity("session", "job", 3, "cancel", "full_plus", "full_access");
    const result = await f.module.implementation({ action: "cancel", jobId: "job" }, {
      sharedState: { currentSessionId: "session" },
      executionAuthority: { toolPermissionMode: "full_access", executionIdentity: saved },
    });
    expect(result).toMatchObject({ ok: false, error: "schedule_job_not_found" });
    expect(f.service.cancel).not.toHaveBeenCalled();
  });
});

describe("schedule target execution authority", () => {
  test.each(targets)("%s rejects higher access in any chat before exposing target data", async (action) => {
    const f = fixture("full_plus");
    for (const sessionId of ["session", "another-chat"]) {
      await expect(f.bind(action, "full_access", sessionId)).rejects.toThrow("schedule_job_not_found");
      const binding = await f.bind(action, "full_plus", sessionId);
      expect(binding.requiresApproval).not.toBe(true);
      expect(JSON.stringify(binding)).not.toContain("PRIVATE TASK");
    }
    f.job.environmentId = "other";
    await expect(f.bind(action, "full_plus")).rejects.toThrow("schedule_job_not_found");
    expect(f.service.listRuns).not.toHaveBeenCalled();
    for (const mutation of f.mutations()) expect(mutation).not.toHaveBeenCalled();
  });

  test.each(targets)("%s discloses only target metadata and leaves Ask to request policy", async (action) => {
    const f = fixture("ask");
    const binding = await f.bind(action, "ask", "another-chat");
    expect(binding.requiresApproval).not.toBe(true);
    expect(binding.metadata).toMatchObject({ scheduleJobId: "job", scheduleAction: action,
      scheduleExpectedRevision: 3, scheduleToolPermissionMode: "ask" });
    expect(JSON.stringify(binding)).not.toContain("PRIVATE TASK");
  });

  test.each(["list", "create"])("%s remains untargeted and does not request extra approval", async (action) => {
    const f = fixture();
    const binding = await f.bind(action);
    expect(binding.requiresApproval).not.toBe(true);
    expect(binding.identity).toBe((await f.bind(action)).identity);
    expect(f.service.get).not.toHaveBeenCalled();
  });

  test("binding requires the caller's session ID before any mutation", async () => {
    const f = fixture();
    await expect(f.bind("pause", "full_plus", "")).rejects.toThrow("schedule_session_required");
    for (const mutation of f.mutations()) expect(mutation).not.toHaveBeenCalled();
  });

  test.each(["list", "get"])("%s refuses absent or mismatched read authority, even in the owning chat", async action => {
    const f = fixture();
    const params = { action, jobId: f.job.id };
    const sharedState = { currentSessionId: f.job.sessionId };
    const other = await f.bind(action, "full_access", "another-chat");
    expect(await f.module.implementation(params, { sharedState })).toMatchObject({
      ok: false, error: "schedule_execution_authority_required",
    });
    const result = await f.module.implementation(params, {
      sharedState,
      executionAuthority: { toolPermissionMode: "full_access", executionIdentity: other.identity },
    });
    expect(result).toMatchObject({ ok: false, error: "schedule_execution_identity_mismatch" });
    expect(f.service.list).not.toHaveBeenCalled();
    expect(f.service.listRuns).not.toHaveBeenCalled();
  });

  test.each(["id", "owner", "revision", "permission"])("get rejects a changed target %s before loading history", async change => {
    const f = fixture();
    const currentSessionId = f.job.sessionId;
    const binding = await f.bind("get");
    if (change === "id") f.job.id = "new-id";
    if (change === "owner") f.job.sessionId = "new-owner";
    if (change === "revision") f.job.revision++;
    if (change === "permission") f.job.toolPermissionMode = "full_plus";
    const result = await f.module.implementation({ action: "get", jobId: f.job.id }, {
      sharedState: { currentSessionId },
      executionAuthority: { toolPermissionMode: "full_access", executionIdentity: binding.identity },
    });
    expect(result).toMatchObject({
      ok: false,
      error: change === "permission" ? "schedule_job_not_found" : "schedule_execution_identity_mismatch",
    });
    expect(f.service.listRuns).not.toHaveBeenCalled();
  });

  test.each(actions)("%s requires trusted binding and forwards its exact atomic guard", async (action) => {
    const f = fixture();
    const params = { action, jobId: "job" };
    const context: ToolExecutionContext = { sharedState: { currentSessionId: "session" } };
    const binding = await f.bind(action);
    for (const untrusted of [context, { ...context, executionAuthority: { toolPermissionMode: "full_access" as const, executionIdentity: "forged" } }]) {
      const result = await f.module.implementation({ ...params, executionAuthority: binding, toolPermissionMode: "full_plus" }, untrusted);
      expect(result.ok).toBe(false);
    }
    for (const mutation of f.mutations()) expect(mutation).not.toHaveBeenCalled();
    expect((await f.module.implementation(params, { ...context,
      executionAuthority: { toolPermissionMode: "full_access", executionIdentity: binding.identity } })).ok).toBe(true);
    const mutation = action === "run_now" ? f.service.runNow : f.service[action];
    expect(mutation).toHaveBeenCalledOnce();
    expect(mutation.mock.calls[0]).toEqual(action === "update"
      ? ["job", {}, { sessionId: "session", expectedRevision: 3 }]
      : ["job", { sessionId: "session", expectedRevision: 3 }]);
  });

  test.each(["revision", "action", "request_permission", "target_permission"])("%s cannot reuse a previous execution identity", async (change) => {
    const f = fixture();
    const binding = await f.bind("pause");
    if (change === "revision") f.job.revision += 1;
    if (change === "target_permission") f.job.toolPermissionMode = "ask";
    const result = await f.module.implementation({ action: change === "action" ? "cancel" : "pause", jobId: "job" }, {
      sharedState: { currentSessionId: "session" }, executionAuthority: {
        toolPermissionMode: change === "request_permission" ? "full_plus" : "full_access", executionIdentity: binding.identity,
      },
    });
    expect(result).toMatchObject({ ok: false, error: "schedule_execution_identity_mismatch" });
    for (const mutation of f.mutations()) expect(mutation).not.toHaveBeenCalled();
  });
});
