import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { RuntimeConfig } from "../ports.js";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import { createFileSchedulerStore } from "../scheduler/file-store.js";
import { journalTransactionName } from "../scheduler/journal-files.js";
import { createSchedulerService } from "../scheduler/scheduler-service.js";
import { makeSchedulerRun } from "../scheduler/run-records.js";

test("inspection filters the latest 20 runs by their saved access, regardless of chat", async () => {
  const directory = await mkdtemp(join(tmpdir(), "schedule-tool-history-"));
  const now = Date.parse("2026-09-06T08:00:00.000Z");
  const store = createFileSchedulerStore(directory);
  const start = vi.fn();
  const service = createSchedulerService({
    environmentId: "test",
    store,
    now: () => now,
    tickIntervalMs: 1_000_000,
    executor: {
      sessionExists: async () => true,
      tryReserve: () => () => {},
      start,
    },
  });
  const module = createSchedulingToolModule(
    service,
    { runtimeId: "test" } as RuntimeConfig,
    async () => {},
  );
  let hidden: string | undefined;
  try {
    await service.start();
    const job = await service.create({
      sessionId: "session",
      title: "Summary",
      prompt: "Future task",
      modelProfileId: "model",
      agentMode: "fast",
      toolPermissionMode: "ask",
      timeZone: "UTC",
      schedule: { kind: "daily", at: "09:00" },
    });
    const inspect = async (sessionId: string, toolPermissionMode: typeof job.toolPermissionMode) => {
      const params = { action: "get", jobId: job.id };
      const binding = await module.adapter!.executionBinding!(
        { tool: "schedules", params }, { sessionId, toolPermissionMode },
      );
      return module.implementation(params, {
        sharedState: { currentSessionId: sessionId },
        executionAuthority: { toolPermissionMode, executionIdentity: binding.identity },
      });
    };
    const empty = await inspect(job.sessionId, "ask");
    const details = JSON.parse(empty.content).job;
    expect(details).toMatchObject({ id: job.id, prompt: job.prompt, schedule: job.schedule });
    expect(details).not.toHaveProperty("sessionId");
    expect(JSON.parse(empty.content).runs).toEqual([]);
    const history = Array.from({ length: 60 }, (_, index) => ({
      ...makeSchedulerRun(
        job,
        new Date(now - 60_000 + index * 1000).toISOString(),
        "schedule",
      ),
      status: "succeeded" as const,
      prompt: `Historical task ${index}` + "p".repeat(8192),
      resultText: `Historical result ${index}` + "r".repeat(8192),
      resultMessageId: `private-message-${index}`,
    }));
    // A later reduction of the Job's access does not declassify previous results.
    history[53].toolPermissionMode = "full_access";
    delete history[55].toolPermissionMode; // Legacy runs used Full.
    history[57].toolPermissionMode = "full_plus";
    await store.update((state) => {
      state.runs.push(...history.slice(0, 40));
    });
    const manifest = JSON.parse(
      await readFile(join(directory, "scheduler-journal.json"), "utf8"),
    );
    const generation = join(directory, manifest.generation);
    const oldFile = join(generation, journalTransactionName(manifest.sequence));
    await store.update((state) => {
      state.runs.push(...history.slice(40));
    });
    // The owner already indexed the old payloads. Inspecting the latest page must
    // not read this older transaction at all; a full-history read still needs it.
    await rename(oldFile, oldFile + ".held");
    hidden = oldFile;
    await expect(service.listRuns(job.id)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const recent = history.slice(40);
    const visible = {
      ask: recent.filter(run => run.toolPermissionMode === "ask"),
      full_access: recent.filter(run => run.toolPermissionMode !== "full_plus"),
      full_plus: recent,
    };
    for (const mode of ["ask", "full_access", "full_plus"] as const) {
      const result = await inspect("another-session", mode);
      expect(result.ok).toBe(true);
      expect(JSON.parse(result.content)).toEqual({
        job: details,
        runs: visible[mode].map(({ id, jobId, jobRevision, status, trigger, timeZone, toolPermissionMode, scheduledAt }) =>
          ({ id, jobId, jobRevision, status, trigger, timeZone, toolPermissionMode, scheduledAt })),
      });
      expect(result.content).not.toMatch(/Historical|private-message|"sessionId"|"requestId"/);
      expect(result.data?.mutationEvidence).toBe(false);
    }
    const own = await inspect(job.sessionId, "ask");
    expect(JSON.parse(own.content)).toMatchObject({
      job: details,
      runs: visible.ask.map(({ id, resultText, prompt }) => ({ id, resultText, prompt })),
    });
    expect(own.content).not.toMatch(/private-message|"sessionId"|"requestId"/);
    expect(start).not.toHaveBeenCalled();
    await rename(oldFile + ".held", oldFile);
    hidden = undefined;
    expect(await service.listRuns(job.id)).toEqual(history);
  } finally {
    if (hidden) await rename(hidden + ".held", hidden);
    await service.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
