import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { beforeEach, expect, test, vi } from "vitest";
import { callWindowsSandboxWorker } from "../command-sandbox/host/wsl-runtime-control.js";
import { windowsControlReply } from "../command-sandbox/host/wsl-runtime-reply.js";
import { windowsSandboxWorkerInvocation } from "../command-sandbox/host/wsl-runtime-launcher.js";

vi.mock("../command-sandbox/host/wsl-runtime-launcher.js", () => ({windowsSandboxWorkerInvocation: vi.fn()}));
const worker = vi.mocked(windowsSandboxWorkerInvocation);
const nativeStatus = {platform: "win32", state: "ready", message: "Ready"};
const expected = {...nativeStatus, platform: "linux", windowsSandboxFromWsl: true};
function fixture(script: string, cwd?: string) {
  worker.mockResolvedValue({file: process.execPath, args: ["-e", script], env: {}, cwd});
}
beforeEach(() => vi.resetAllMocks());

test("only explicit setup grants provisioning and forwards recognized progress to the settings view", async () => {
  const report = vi.fn();
  const cwd = realpathSync(tmpdir());
  fixture(`if (process.cwd() !== ${JSON.stringify(cwd)}) process.exit(1); process.stderr.write("ABOT_PHASE wsl_"); setTimeout(() => {
    process.stderr.write("install\\r\\nprivate diagnostic\\nABOT_PHASE unknown\\nABOT_PHASE verify\\n");
    console.log(${JSON.stringify(JSON.stringify(nativeStatus))});
  }, 5)`, cwd);
  await expect(callWindowsSandboxWorker("setup", report)).resolves.toEqual(expected);
  expect(worker).toHaveBeenCalledExactlyOnceWith("setup", true);
  expect(report.mock.calls).toEqual([["wsl_install"], ["verify"]]);
});

test.each(["status", "update", "auto"] as const)("the %s operation cannot provision a worker", async operation => {
  fixture("console.log(" + JSON.stringify(JSON.stringify(nativeStatus)) + ")");
  const result = operation === "auto" ? await callWindowsSandboxWorker("auto") : await callWindowsSandboxWorker(operation);
  expect(result).toEqual(expected);
  expect(worker).toHaveBeenCalledExactlyOnceWith(operation, false);
});

test("history preserves the finished native result and marks its execution target for the WSL client", () => {
  const value = {state: "finished", status: nativeStatus, finishedAt: 1000, operation: "update"};
  expect(windowsControlReply("passive", JSON.stringify(value), false)).toEqual({...value, status: expected});
  expect(windowsControlReply("passive", '{"state":"idle"}', false)).toEqual({state: "idle"});
  expect(windowsControlReply("auto", "null", false)).toBeUndefined();
  expect(windowsControlReply("enable", '{"available":true,"enabled":true}', false)).toEqual({available: true, enabled: true});
});

test.each([
  ["status", {...nativeStatus, platform: "linux"}],
  ["status", {...nativeStatus, message: "C:\\private\\trace"}],
  ["status", {...nativeStatus, message: "unknown\nprivate diagnostic"}],
  ["status", {...nativeStatus, updateAvailable: true}],
  ["status", {...nativeStatus, trace: "private diagnostic"}],
  ["passive", {state: "checked", status: nativeStatus, finishedAt: 10, operation: "update"}],
  ["passive", {state: "preparing", message: "private diagnostic"}],
  ["passive", {state: "preparing", message: "Checking the managed Lima tools on this Mac."}],
  ["preference", {available: false, enabled: true}],
] as const)("rejects a malformed %s reply without publishing its contents", (operation, value) => {
  expect(() => windowsControlReply(operation, JSON.stringify(value), false)).toThrow(/^sandbox_windows_worker_failed$/);
});

test("accepts only public failure codes on nonzero exit and rejects oversized even superficially valid output", async () => {
  fixture('console.log(JSON.stringify({error:"sandbox_auto_update_unavailable"}));process.exitCode=1');
  await expect(callWindowsSandboxWorker("enable")).rejects.toThrow(/^sandbox_auto_update_unavailable$/);
  fixture('console.error("private diagnostic");console.log(JSON.stringify({error:"private diagnostic"}));process.exitCode=1');
  await expect(callWindowsSandboxWorker("enable")).rejects.toThrow(/^sandbox_windows_worker_failed$/);
  fixture('process.stdout.write(" ".repeat(32768) + "null")');
  await expect(callWindowsSandboxWorker("auto")).rejects.toThrow(/^sandbox_windows_worker_failed$/);
});
