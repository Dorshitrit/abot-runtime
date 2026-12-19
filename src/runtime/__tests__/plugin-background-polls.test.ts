import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { RuntimeEnvironment } from "../../web-ui/local-runtime/contracts.js";
import { PluginManagementRoutes } from "../../web-ui/local-runtime/plugin-management-routes.js";
import { requirePluginOwnersIdle } from "../../web-ui/local-runtime/plugin-mutation-admission.js";
import type { AgentApplicationDetail } from "../agents/application-contracts.js";
import { createAgentApplicationObserver } from "../agents/application-observer.js";
import { createAgentScheduleService } from "../agents/schedule-service.js";
import { LocalRuntimeOwnerActivity } from "../local-host/owner-activity.js";
import { inspectPluginPackage, installPluginPackage } from "../plugins/installation/service.js";
import { agentsScheduleFixture } from "./support/agents-schedule-fixture.js";
import { configurationRequest, pluginConfigurationFixture } from "./support/plugin-configuration-fixture.js";
import { communityArchive, pluginSource, sourceFetcher } from "./support/plugin-installation-fixture.js";

function owner() {
  const activity = new LocalRuntimeOwnerActivity();
  const environment = {
    getOwnership: () => "owner",
    isOwnerIdle: activity.isIdle.bind(activity),
  } as RuntimeEnvironment;
  const requireMutationIdle = () => requirePluginOwnersIdle({
    environments: [environment], busy: false, unavailable: false,
  });
  return { activity, requireMutationIdle };
}

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  return { waiting, release };
}

test("configuration saves during two background scans, but actual work blocks a second save", async () => {
  const f = await pluginConfigurationFixture();
  const { activity, requireMutationIdle } = owner();
  const routes = new PluginManagementRoutes({ ...f, requireMutationIdle });
  const save = (query: string) => configurationRequest(routes, "PUT", {
    revision: f.view().revision, settings: { query },
  });
  const read = barrier();
  const work = barrier();
  const refreshing = barrier();
  const detail = { agent: { id: "agent-a" }, status: "working", mission: { status: "active" } } as AgentApplicationDetail;
  const observer = createAgentApplicationObserver({
    runTick: (poll) => activity.runPoll(poll),
    application: {
      snapshot: async () => { await read.waiting; return { revision: 1, agents: [detail] }; },
      refresh: async () => { refreshing.release(); await work.waiting; return detail; },
    },
  });
  const scan = activity.runPoll(() => work.waiting);
  const started = observer.start();
  try {
    expect(activity.isIdle()).toBe(false);
    await expect(activity.runExclusive(async () => {})).rejects.toThrow("runtime_maintenance_busy");
    expect((await save("saved")).status).toBe(200);
    expect(f.view().settings.query).toBe("saved");
    const revision = f.view().revision;
    read.release();
    await refreshing.waiting;
    expect(await save("blocked")).toMatchObject({ status: 409, payload: { error: "plugin_runtime_busy" } });
    expect(f.view()).toMatchObject({ revision, settings: { query: "saved" } });
  } finally {
    read.release();
    work.release();
    await Promise.all([scan, started, observer.stop()]);
  }
  expect(activity.isIdle()).toBe(true);
});

test("installation can publish during a scan while shutdown still waits for the scan", async () => {
  const { rootDir } = await pluginConfigurationFixture(false);
  const { activity, requireMutationIdle } = owner();
  const read = barrier();
  const scan = activity.runPoll(() => read.waiting);
  let drained = false;
  try {
    const download = sourceFetcher(await communityArchive());
    const review = await inspectPluginPackage(rootDir, pluginSource, download);
    await installPluginPackage({
      rootDir, download, requireMutationIdle,
      input: { source: review.source, digest: review.digest },
      saveSelection: async () => { requireMutationIdle(); },
    });
    expect(existsSync(join(rootDir, "plugins", review.id, "plugin.json"))).toBe(true);
    activity.stop();
    void activity.whenIdle().then(() => { drained = true; });
    await expect(activity.runPoll(async () => {})).rejects.toThrow("local_runtime_owner_stopped");
    expect(drained).toBe(false);
  } finally {
    read.release();
    await scan;
  }
  await activity.whenIdle();
  expect(drained).toBe(true);
});

test("a due schedule blocks before checking its Agent and stays blocked through admission", async () => {
  const f = await agentsScheduleFixture();
  const { activity, requireMutationIdle } = owner();
  const checks: boolean[] = [];
  const service = createAgentScheduleService({
    filename: f.filename, now: f.now, runTick: (poll) => activity.runPoll(poll),
    application: {
      detail: async () => { checks.push(activity.isIdle("exclude-passive-polls")); return f.detail(); },
      send: async (...args) => { checks.push(activity.isIdle("exclude-passive-polls")); return f.send(...args); },
    },
  });
  try {
    await f.service.create(f.input);
    const scan = service.tick();
    expect(activity.isIdle()).toBe(false);
    expect(requireMutationIdle).not.toThrow();
    await scan;
    expect(checks).toEqual([]);
    f.advance(1000);
    await service.tick();
    expect(checks.length).toBeGreaterThanOrEqual(2);
    expect(checks).not.toContain(true);
    expect(f.send).toHaveBeenCalledOnce();
    expect(requireMutationIdle).not.toThrow();
  } finally {
    await service.stop();
    await f.dispose();
  }
});

test("passive reads cannot hide a foreground request or a progress callback", async () => {
  const { activity, requireMutationIdle } = owner();
  const read = barrier();
  const scan = activity.runPoll(() => read.waiting);
  let idleDuringProgress: boolean | undefined;
  const observer = createAgentApplicationObserver({
    runTick: (poll) => activity.runPoll(poll),
    application: {
      snapshot: async () => ({ revision: 1, agents: [] }),
      refresh: async () => { throw new Error("unexpected refresh"); },
    },
    onSnapshot: async () => { idleDuringProgress = activity.isIdle("exclude-passive-polls"); },
  });
  try {
    const request = activity.run(async () => {});
    expect(requireMutationIdle).toThrow("Your agent is working");
    await request;
    await observer.start();
    expect(idleDuringProgress).toBe(false);
    await expect(activity.runPoll(async () => { throw new Error("read failed"); })).rejects.toThrow("read failed");
    expect(requireMutationIdle).not.toThrow();
  } finally {
    read.release();
    await Promise.all([scan, observer.stop()]);
  }
  expect(activity.isIdle()).toBe(true);
});
