import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workFolderExpiry } from "../project-checkpoints/work-folder-expiry.js";

const { prune, trace } = vi.hoisted(() => ({
  prune: vi.fn<(runtimeDir: string) => Promise<number | undefined>>(),
  trace: vi.fn(),
}));
vi.mock("../project-checkpoints/work-folder.js", () => ({ pruneWorkFolderCheckpoints: prune }));
vi.mock("../observability/debug-logger.js", () => ({ traceDebug: trace }));

const hour = 60 * 60 * 1000;
const day = 24 * hour;

beforeEach(() => {
  vi.useFakeTimers();
  prune.mockReset().mockResolvedValue(undefined);
  trace.mockClear();
});
afterEach(() => { vi.useRealTimers(); });

it("sweeps once at startup, discovers new points while idle and wakes at the earliest expiry", async () => {
  const expiry = workFolderExpiry("dev");
  const deadline = Date.now() + 2 * day + 500;
  prune.mockResolvedValueOnce(undefined).mockResolvedValueOnce(deadline).mockResolvedValueOnce(deadline);
  await Promise.all([expiry.start(), expiry.start()]);
  expect(prune).toHaveBeenCalledExactlyOnceWith("dev");
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(2 * day + 499);
  expect(prune).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(prune).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(1);
  await expiry.stop();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(day);
  expect(prune).toHaveBeenCalledTimes(4);
  await expiry.start();
  expect(prune).toHaveBeenCalledTimes(5);
  expect(vi.getTimerCount()).toBe(1);
  await expiry.stop();
});

it("keeps startup available after a failed sweep, backs off and resumes normal scheduling", async () => {
  const expiry = workFolderExpiry("dev");
  prune.mockRejectedValueOnce(new Error("private storage path"));
  await expiry.start();
  expect(trace).toHaveBeenCalledExactlyOnceWith("runtime.checkpoints", "work_folder.cleanup_failed", {});
  await vi.advanceTimersByTimeAsync(hour - 1);
  expect(prune).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(prune).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(day - 1);
  expect(prune).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(1);
  await expiry.stop();
});

it("drains an in-flight sweep on shutdown without rearming a timer", async () => {
  const expiry = workFolderExpiry("prod");
  let finish!: () => void;
  prune.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(undefined); }));
  const startup = expiry.start();
  const stopped = vi.fn();
  const shutdown = expiry.stop().then(stopped);
  await vi.advanceTimersByTimeAsync(day);
  expect(stopped).not.toHaveBeenCalled();
  expect(prune).toHaveBeenCalledExactlyOnceWith("prod");
  finish();
  await Promise.all([startup, shutdown]);
  expect(stopped).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("retiring a previous sweep cannot start a second timer after a quick restart", async () => {
  const expiry = workFolderExpiry("dev");
  let finish!: () => void;
  prune.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(undefined); }));
  const startup = expiry.start();
  const shutdown = expiry.stop();
  await expiry.start();
  finish();
  await Promise.all([startup, shutdown]);
  expect(vi.getTimerCount()).toBe(1);
  await expiry.stop();
  expect(vi.getTimerCount()).toBe(0);
});
