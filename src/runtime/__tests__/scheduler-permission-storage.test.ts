import { describe, expect, test } from "vitest";
import {
  parseStoredJob,
  parseStoredRun,
} from "../scheduler/snapshot-validation.js";
import { makeSchedulerRun } from "../scheduler/run-records.js";
import {
  requireRequestSchedulerJob,
  requireRequestSchedulerRun,
} from "../scheduler/scheduler-target.js";
import type { SchedulerJob } from "../scheduler/contracts.js";

const job: SchedulerJob = {
  id: "job",
  environmentId: "test",
  sessionId: "session",
  title: "Task",
  prompt: "Task",
  modelProfileId: "model",
  agentMode: "fast",
  toolPermissionMode: "full_plus",
  timeZone: "UTC",
  schedule: { kind: "daily", at: "09:00" },
  state: "active",
  createdAt: "2026-09-24T00:00:00Z",
  updatedAt: "2026-09-24T00:00:00Z",
  nextRunAt: "2026-09-25T09:00:00Z",
  revision: 2,
};

describe("scheduler persisted permission", () => {
  test("reads legacy runs without deriving permission from the current FULL+ job", () => {
    const run = makeSchedulerRun(job, "2026-09-24T09:00:00Z", "schedule");
    delete run.toolPermissionMode;
    const restored = requireRequestSchedulerRun(parseStoredRun(run));
    expect(restored.toolPermissionMode).toBeUndefined();
    expect(restored.toolPermissionMode ?? "full_access").toBe("full_access");
    expect(requireRequestSchedulerJob(parseStoredJob(job)).toolPermissionMode).toBe(
      "full_plus",
    );
  });
  test("retains Ask after reloading both the job and its run", () => {
    const saved = requireRequestSchedulerJob(
      parseStoredJob({ ...job, toolPermissionMode: "ask" }),
    );
    const run = makeSchedulerRun(saved, "2026-09-24T09:00:00Z", "schedule");
    expect(saved.toolPermissionMode).toBe("ask");
    expect(requireRequestSchedulerRun(parseStoredRun(run)).toolPermissionMode).toBe("ask");
  });

  test.each(["ASK", "FULL+", null])(
    "rejects unsupported stored run authority %s",
    (mode) => {
      const run = makeSchedulerRun(job, "2026-09-24T09:00:00Z", "schedule");
      expect(() =>
        parseStoredRun({ ...run, toolPermissionMode: mode }),
      ).toThrow();
      expect(() =>
        parseStoredJob({ ...job, toolPermissionMode: mode }),
      ).toThrow();
    },
  );
});
