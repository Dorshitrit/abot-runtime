import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { WindowsAccessWorker } from "../local-host/windows-access-worker.js";

vi.mock("node:child_process", () => ({spawn: vi.fn()}));

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(() => true),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return {child, worker: new WindowsAccessWorker("fixture", [])};
}

afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });

test.each(["", "bad\0path", "x".repeat(32_768)])("invalid path data never reaches PowerShell", async path => {
  const {worker} = fixture();
  await expect(worker.verify(path, false)).rejects.toThrow("windows_access_worker_failed");
  expect(spawn).not.toHaveBeenCalled();
});

test.each(["invalid", "two frames", "partial EOF", "stderr limit", "broken pipe", "cancel"] as const)(
  "%s rejects both the active and queued ACL check and never starts a replacement process", async failure => {
    const {child, worker} = fixture();
    const sent = once(child.stdin, "data");
    const active = expect(worker.verify("first", false)).rejects.toThrow("windows_access_worker_failed");
    const queued = expect(worker.verify("second", false)).rejects.toThrow("windows_access_worker_failed");
    await sent;
    switch (failure) {
      case "invalid": child.stdout.write("9\n"); break;
      case "two frames": child.stdout.write("0\n0\n"); break;
      case "partial EOF": child.stdout.end("0"); break;
      case "stderr limit": child.stderr.write(Buffer.alloc(16_385)); break;
      case "broken pipe": child.stdin.emit("error", new Error("EPIPE")); break;
      case "cancel": worker.close(); break;
    }
    await Promise.all([active, queued]);
    await expect(worker.verify("later", false)).rejects.toThrow("windows_access_worker_failed");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

test("each check gets a fresh ten-second deadline when its turn starts", async () => {
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  const {child, worker} = fixture();
  const firstSent = once(child.stdin, "data");
  const first = worker.verify("α", false);
  const second = worker.verify("א", true);
  const [firstFrame] = await firstSent;
  expect(firstFrame.toString()).toBe("V" + Buffer.from("α", "utf16le").toString("base64") + "\n");
  await vi.advanceTimersByTimeAsync(6_000);
  const secondSent = once(child.stdin, "data");
  child.stdout.write("0\r");
  child.stdout.write("\n");
  await first;
  const [secondFrame] = await secondSent;
  expect(secondFrame.toString()).toBe("C" + Buffer.from("א", "utf16le").toString("base64") + "\n");
  const denied = expect(second).rejects.toMatchObject({code: 4});
  await vi.advanceTimersByTimeAsync(6_000);
  child.stdout.write("4\n");
  await denied;
  const thirdSent = once(child.stdin, "data");
  const timedOut = expect(worker.verify("unanswered", false)).rejects.toMatchObject({
    message: "windows_access_worker_failed", cause: "windows_access_timeout",
  });
  await thirdSent;
  await vi.advanceTimersByTimeAsync(10_000);
  await timedOut;
  await expect(worker.verify("later", false)).rejects.toThrow("windows_access_worker_failed");
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(child.kill).toHaveBeenCalledTimes(1);
});
