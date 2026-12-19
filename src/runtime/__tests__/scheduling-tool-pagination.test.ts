import { describe, expect, it, vi } from "vitest";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import type { RuntimeConfig } from "../ports.js";
import type { SchedulerJob, SchedulerService } from "../scheduler/contracts.js";

function fixture(count = 205) {
  const jobs: SchedulerJob[] = Array.from({ length: count }, (_, index) => ({
    id: `job-${String(index).padStart(3, "0")}`,
    environmentId: "dev",
    sessionId: "conversation",
    title: `Task ${index}`,
    prompt: "Stored future prompt must remain private to explicit get.",
    modelProfileId: "model",
    agentMode: "reasoning",
    toolPermissionMode: "full_access",
    timeZone: "UTC",
    schedule: { kind: "daily", at: "09:00" },
    state: index < 100 ? "completed" : "active",
    revision: 1,
    createdAt: new Date(Date.UTC(2026, 8, 6) + index).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 8, 6) + index).toISOString(),
    nextRunAt: null,
  }));
  const list = vi.fn<SchedulerService["list"]>().mockResolvedValue(jobs);
  const get = vi.fn<SchedulerService["get"]>(
    async (id) => jobs.find((job) => job.id === id) ?? null,
  );
  const listRuns = vi.fn<SchedulerService["listRuns"]>().mockResolvedValue([]);
  const runNow = vi.fn<SchedulerService["runNow"]>();
  const service = {
    list,
    get,
    listRuns,
    runNow,
  } as unknown as SchedulerService;
  const module = createSchedulingToolModule(
    service,
    { runtimeId: "dev" } as RuntimeConfig,
    async () => {},
  );
  const invoke = async (params: Record<string, unknown>) => {
    const sessionId = "conversation";
    const toolPermissionMode = "full_access";
    const binding = await module.adapter!.executionBinding!(
      { tool: "schedules", params }, { sessionId, toolPermissionMode },
    );
    return module.implementation(params, {
      sharedState: { currentSessionId: sessionId },
      executionAuthority: { toolPermissionMode, executionIdentity: binding.identity },
    });
  };
  return { jobs, list, runNow, module, invoke };
}

describe("scheduling tool pagination", () => {
  it("discovers every Job beyond the oldest 100 through bounded newest-first pages", async () => {
    const f = fixture();
    const first = JSON.parse((await f.invoke({ action: "list" })).content);
    expect(first.jobs).toHaveLength(100);
    expect(first.jobs[0].id).toBe("job-204");
    expect(first.omittedCount).toBe(105);
    expect(first.nextCursor).toBe("job-105");
    const second = JSON.parse(
      (await f.invoke({ action: "list", cursor: first.nextCursor })).content,
    );
    const third = JSON.parse(
      (await f.invoke({ action: "list", cursor: second.nextCursor })).content,
    );
    expect(second.jobs).toHaveLength(100);
    expect(third.jobs).toHaveLength(5);
    expect(third.nextCursor).toBeNull();
    expect(third.omittedCount).toBe(0);
    const all = [...first.jobs, ...second.jobs, ...third.jobs];
    expect(new Set(all.map((job) => job.id)).size).toBe(205);
    expect(all.every((job) => !("prompt" in job))).toBe(true);
    expect(f.list.mock.calls).toEqual([[], [], []]);
    expect(f.runNow).not.toHaveBeenCalled();
    expect(f.jobs[0].id).toBe("job-000");
  });

  it("filters by authority before counting, paging, and resolving cursors across chats", async () => {
    const f = fixture(6);
    f.jobs[5].toolPermissionMode = "full_plus";
    f.jobs[4].sessionId = "another-chat";
    f.jobs[3].environmentId = "elsewhere";
    f.jobs[2].sessionId = "another-chat";
    f.jobs[2].toolPermissionMode = "full_plus";
    f.jobs[1].toolPermissionMode = "ask";
    const first = JSON.parse((await f.invoke({ action: "list", limit: 2 })).content);
    expect(first.jobs.map((job: SchedulerJob) => job.id)).toEqual(["job-004", "job-001"]);
    expect(first).toMatchObject({ nextCursor: "job-001", omittedCount: 1 });
    expect(Object.keys(first.jobs[0]).sort()).toEqual(Object.keys(first.jobs[1]).sort());
    expect(first.jobs[0]).not.toHaveProperty("prompt");
    for (const cursor of ["job-005", "job-003", "job-002"]) {
      expect(await f.invoke({ action: "list", cursor })).toMatchObject({
        ok: false, error: "schedule_cursor_not_found",
      });
    }
    f.jobs[1].toolPermissionMode = "full_plus";
    expect(await f.invoke({ action: "list", cursor: first.nextCursor })).toMatchObject({
      ok: false, error: "schedule_cursor_not_found",
    });
  });

  it("keeps exact cursor binding after new Jobs are added and metadata is edited", async () => {
    const f = fixture(5);
    const first = JSON.parse(
      (await f.invoke({ action: "list", limit: 2 })).content,
    );
    expect(first.jobs.map((job: { id: string }) => job.id)).toEqual([
      "job-004", "job-003",
    ]);
    f.jobs.push({
      ...f.jobs[4],
      id: "new-job",
      createdAt: "2026-09-07T00:00:00.000Z",
    });
    f.jobs[3].title = "Renamed cursor Job";
    const second = JSON.parse(
      (await f.invoke({ action: "list", limit: 2, cursor: first.nextCursor }))
        .content,
    );
    expect(second.jobs.map((job: { id: string }) => job.id)).toEqual([
      "job-002", "job-001",
    ]);
    const direct = JSON.parse(
      (await f.invoke({ action: "get", jobId: "job-002" })).content,
    );
    expect(direct.job.id).toBe("job-002");
    expect(direct.job.prompt).toBe(f.jobs[2].prompt);
  });

  it("rejects unknown or stale cursors without restarting the listing", async () => {
    const f = fixture(5);
    const first = JSON.parse(
      (await f.invoke({ action: "list", limit: 2 })).content,
    );
    f.jobs.splice(3, 1);
    for (const cursor of [first.nextCursor, "unknown-job", ""]) {
      expect(await f.invoke({ action: "list", cursor })).toMatchObject({
        ok: false,
      });
    }
    expect(f.list.mock.calls.every(args => args.length === 0)).toBe(true);
    expect(f.runNow).not.toHaveBeenCalled();
  });

  it.each([0, -1, 101, 1.5, "20", Number.NaN, null])(
    "rejects invalid page limit %j",
    async (limit) => {
      const f = fixture(1);
      expect(await f.invoke({ action: "list", limit })).toMatchObject({
        ok: false,
        error: "schedule_page_limit_invalid",
      });
    },
  );

  it("declares bounded pagination only on the read-only list operation", () => {
    const f = fixture(0);
    const operations = f.module.normalInvocation!.operations;
    const list = operations.find((item) => item.operationId === "list")!;
    expect(list.effect).toBe("read_only");
    expect(list.input.properties.limit).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 100,
    });
    expect(list.input.properties.cursor).toMatchObject({ type: "string" });
    for (const operation of operations.filter(
      (item) => item.operationId !== "list",
    )) {
      expect(operation.input.properties).not.toHaveProperty("cursor");
      expect(operation.input.properties).not.toHaveProperty("limit");
    }
  });
});
