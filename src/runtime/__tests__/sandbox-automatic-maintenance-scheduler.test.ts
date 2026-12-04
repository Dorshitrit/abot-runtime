import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cancelScheduledSandboxAutoUpdate, scheduleSandboxAutoUpdate } from "../command-sandbox/host/automatic-maintenance-scheduler.js";

const maintain = vi.hoisted(() => vi.fn());
vi.mock("../command-sandbox/host/readiness.js", () => ({runAutomaticSandboxMaintenance: maintain}));

beforeEach(() => { vi.useFakeTimers(); maintain.mockReset(); });
afterEach(() => { cancelScheduledSandboxAutoUpdate(); vi.useRealTimers(); });

test("startup schedules a nonblocking check without a model command or an open browser", async () => {
  maintain.mockResolvedValue(undefined);
  scheduleSandboxAutoUpdate();
  scheduleSandboxAutoUpdate();
  expect(maintain).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(maintain).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(maintain).toHaveBeenCalledOnce();
});

test("only contention schedules another attempt, which rereads current consent and installed state", async () => {
  maintain.mockResolvedValueOnce({busy: true}).mockResolvedValue(undefined);
  scheduleSandboxAutoUpdate();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(maintain).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(maintain).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(maintain).toHaveBeenCalledTimes(2);
});

test.each(["rejected", "setup_required"])("a hard %s failure waits for a new trigger", async outcome => {
  if (outcome === "rejected") maintain.mockRejectedValue(new Error("untrusted installation"));
  else maintain.mockResolvedValue({state: "setup_required"});
  scheduleSandboxAutoUpdate();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(maintain).toHaveBeenCalledOnce();
  scheduleSandboxAutoUpdate();
  await vi.advanceTimersByTimeAsync(1);
  expect(maintain).toHaveBeenCalledTimes(2);
});

test("enabling during a check rechecks once, and shutdown cancels a retry without stopping shared work", async () => {
  let finish!: () => void;
  maintain.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; })).mockResolvedValue({busy: true});
  scheduleSandboxAutoUpdate();
  await vi.advanceTimersByTimeAsync(1);
  scheduleSandboxAutoUpdate();
  scheduleSandboxAutoUpdate();
  expect(maintain).toHaveBeenCalledOnce();
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(maintain).toHaveBeenCalledTimes(2);
  cancelScheduledSandboxAutoUpdate();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(maintain).toHaveBeenCalledTimes(2);
});
