import { afterEach, expect, test } from "vitest";
import { projectToolActivityEvent } from "../../web-ui/app/lib/tool-activity-event.js";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import type { ToolPermissionMode } from "../ports.js";
import type { SchedulerService } from "../scheduler/contracts.js";
import { loadPublicRuntimeConfig } from "./public-runtime-config-fixture.js";
import { schedulerGuardFixture } from "./support/scheduler-guard-fixture.js";

const services: SchedulerService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
});

const controls = {
  title: "Morning news",
  prompt: "Private task with a sensitive detail",
  timeZone: "Asia/Jerusalem",
  delayMs: 60_000,
};

async function setup(mode: ToolPermissionMode, approve = true) {
  const fixture = await schedulerGuardFixture();
  services.push(fixture.service);
  const config = loadPublicRuntimeConfig([]);
  const module = createSchedulingToolModule(fixture.service, config, async () => {});
  const registry = createConfiguredToolRegistry(config, [module]);
  const events: Record<string, unknown>[] = [];
  const executor = createRegisteredToolNormalInvocationExecutor({
    registrations: registry.listNormalInvocations!(),
    toolRegistry: registry,
    requestId: "create-schedule",
    abortSignal: new AbortController().signal,
    toolPermissionMode: mode,
    sharedState: {
      currentSessionId: "session",
      requestContext: {
        agentMode: "fast",
        toolPermissionMode: mode,
        modelPreference: { profileId: "default", scope: "all" },
      },
    },
    onEvent(name, payload) {
      if (name === "tool.completed") events.push({ name, ...payload });
    },
    nextApprovalId: () => "schedule-approval",
    toolApprovalController: { requestToolApproval: async () => ({ approved: approve }) },
  });
  const { handle } = executor.operations.find(
    ({ operation }) => operation.operationId === "create_timer",
  )!;
  const prepared = await executor.prepare({ handle, controls });
  if (prepared.status !== "prepared") throw new Error("Could not prepare timer");
  return { ...fixture, events, prepared };
}

test.each(["ask", "full_access", "full_plus"] as const)(
  "schedule creation projects the committed %s Job without its task prompt",
  async (mode) => {
    const f = await setup(mode);
    expect(f.events).toHaveLength(0);
    expect(await f.prepared.execute()).toMatchObject({ status: "executed", result: { ok: true } });
    const job = (await f.service.list()).find((item) => item.title === controls.title)!;
    expect(job.toolPermissionMode).toBe(mode);
    expect(f.events).toHaveLength(1);
    expect(f.events[0]).toMatchObject({
      tool: "schedules",
      ok: true,
      meta: {
        scheduleAction: "create",
        scheduleCreatedJobId: job.id,
        scheduleTitle: job.title,
        scheduleKind: job.schedule.kind,
        scheduleToolPermissionMode: mode,
        scheduleNextRunAt: job.nextRunAt,
        scheduleTimeZone: job.timeZone,
      },
    });
    const replay = JSON.parse(JSON.stringify(f.events[0]));
    expect(projectToolActivityEvent(replay)?.scheduleCreated).toEqual({
      id: job.id,
      title: job.title,
      kind: "Timer",
      firstRunAt: job.nextRunAt,
      timeZone: job.timeZone,
      mode,
    });
    expect(JSON.stringify(f.events)).not.toContain(controls.prompt);
  },
);

test("denied schedule approval does not report a created Job", async () => {
  const f = await setup("ask", false);
  expect(await f.prepared.execute()).toMatchObject({ status: "rejected" });
  expect(f.events).toHaveLength(0);
  expect(await f.service.list()).toEqual([f.job]);
});

test("failed storage cannot produce a schedule creation receipt", async () => {
  const f = await setup("full_access");
  f.changeBeforeUpdate(async () => { throw new Error("write failed"); });
  expect(await f.prepared.execute()).toMatchObject({ status: "executed", result: { ok: false } });
  expect(f.events).toHaveLength(1);
  expect(f.events[0]).toMatchObject({ ok: false });
  expect(f.events[0]?.meta).not.toHaveProperty("scheduleCreatedJobId");
  expect(projectToolActivityEvent(f.events[0]!)?.scheduleCreated).toBeUndefined();
  expect(await f.service.list()).toEqual([f.job]);
});
