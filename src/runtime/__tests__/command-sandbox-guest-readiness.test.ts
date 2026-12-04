import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { mkdtemp, type FileHandle } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { beforeEach, expect, test, vi } from "vitest";
import type { SandboxCommandResult } from "../../plugin-contract/command-sandbox.js";
import { guestReadinessFailureCode, isGuestReadinessFailure, nodeChildReadinessCode, nodeChildReadinessCommand, verifyGuestSandboxReadiness } from "../command-sandbox/bridge/guest-readiness.js";
import { linuxScratch } from "../command-sandbox/bridge/linux-command.js";
import { disposeLinuxPrivateTree, startLinuxSandbox, verifyLinuxSandboxReadiness } from "../command-sandbox/linux/index.js";
import { pinNamespace, waitForNamespaceExit } from "../command-sandbox/linux/namespace.js";
import { superviseLinuxChild } from "../command-sandbox/linux/supervise.js";

vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(), mkdtemp: vi.fn(),
}));
vi.mock("../command-sandbox/bridge/linux-command.js", () => ({ linuxScratch: vi.fn() }));
vi.mock("../command-sandbox/linux/index.js", () => ({
  disposeLinuxPrivateTree: vi.fn(), startLinuxSandbox: vi.fn(), verifyLinuxSandboxReadiness: vi.fn(),
}));
vi.mock("../command-sandbox/linux/namespace.js", () => ({ pinNamespace: vi.fn(), waitForNamespaceExit: vi.fn() }));

const parent = "/run/abot-sandbox/1000", directory = parent + "/readiness-fixture";
function commandProcess(completion: Promise<SandboxCommandResult> = Promise.resolve({ exitCode: 0 })) {
  return { stdout: new PassThrough(), stderr: new PassThrough(), completion, cancel: vi.fn() };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(verifyLinuxSandboxReadiness).mockResolvedValue(undefined);
  vi.mocked(linuxScratch).mockResolvedValue(parent);
  vi.mocked(mkdtemp).mockResolvedValue(directory);
  vi.mocked(disposeLinuxPrivateTree).mockResolvedValue(undefined);
  vi.mocked(startLinuxSandbox).mockResolvedValue(commandProcess());
});

test("the fixed Node probe sends stdin, delivers EOF and verifies the child stdout", async () => {
  // Local subprocess fixture only. Kernel enforcement is exercised by the
  // disposable Linux acceptance suite and by the installed guest's --ready.
  const {stdout, stderr} = await promisify(execFile)(process.execPath, ["-e", nodeChildReadinessCode],
    {encoding: "utf8", timeout: 4000, maxBuffer: 4096});
  expect(stdout).toBe("child-ready\n");
  expect(stderr).toBe("");
});

test("finishes feature preflight before creating private scratch and waits for completion before cleanup", async () => {
  let verified!: () => void, completed!: (result: SandboxCommandResult) => void;
  vi.mocked(verifyLinuxSandboxReadiness).mockReturnValue(new Promise(resolve => { verified = resolve; }));
  const child = commandProcess(new Promise(resolve => { completed = resolve; }));
  const out = vi.spyOn(child.stdout, "resume"), err = vi.spyOn(child.stderr, "resume");
  vi.mocked(startLinuxSandbox).mockResolvedValue(child);
  const readiness = verifyGuestSandboxReadiness();
  expect(linuxScratch).not.toHaveBeenCalled();
  expect(mkdtemp).not.toHaveBeenCalled();
  expect(startLinuxSandbox).not.toHaveBeenCalled();
  verified();
  await vi.waitFor(() => expect(startLinuxSandbox).toHaveBeenCalledOnce());
  expect(mkdtemp).toHaveBeenCalledExactlyOnceWith(parent + "/readiness-");
  expect(startLinuxSandbox).toHaveBeenCalledExactlyOnceWith({ directory, relativeCwd: ".",
    command: expect.any(String), timeoutMs: 5_000 });
  const command = vi.mocked(startLinuxSandbox).mock.calls[0][0].command;
  expect(command).toContain("/usr/bin/env /usr/bin/node --version && /usr/bin/npm --version && ");
  expect(command).toContain(nodeChildReadinessCommand);
  expect(command).toContain("&& if [ -e /usr/bin/python3 ]; then /usr/bin/python3 -I -c 'import encodings, os; assert b\"ready\".decode() == \"ready\"'; fi");
  expect(vi.mocked(linuxScratch).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(mkdtemp).mock.invocationCallOrder[0]);
  expect(out).toHaveBeenCalledOnce();
  expect(err).toHaveBeenCalledOnce();
  expect(disposeLinuxPrivateTree).not.toHaveBeenCalled();
  completed({ exitCode: 0 });
  await readiness;
  expect(disposeLinuxPrivateTree).toHaveBeenCalledExactlyOnceWith(directory);
});

test.each(["features", "scratch"])("a failed %s preflight never creates scratch or starts a command", async stage => {
  const failure = new Error("sandbox_linux_existing_preflight_failure");
  if (stage === "features") vi.mocked(verifyLinuxSandboxReadiness).mockRejectedValue(failure);
  else vi.mocked(linuxScratch).mockRejectedValue(failure);
  await expect(verifyGuestSandboxReadiness()).rejects.toBe(failure);
  expect(mkdtemp).not.toHaveBeenCalled();
  expect(startLinuxSandbox).not.toHaveBeenCalled();
  expect(disposeLinuxPrivateTree).not.toHaveBeenCalled();
});

test.each<SandboxCommandResult>([{ exitCode: 127 }, { exitCode: null }, { exitCode: 124, timedOut: true },
  { exitCode: 0, timedOut: true }])("an unsuccessful command result rejects readiness and releases its scratch: %j", async result => {
  vi.mocked(startLinuxSandbox).mockResolvedValue(commandProcess(Promise.resolve(result)));
  await expect(verifyGuestSandboxReadiness()).rejects.toThrow(guestReadinessFailureCode);
  expect(disposeLinuxPrivateTree).toHaveBeenCalledExactlyOnceWith(directory);
});

test("startup failure releases scratch without exposing the internal error", async () => {
  vi.mocked(startLinuxSandbox).mockRejectedValue(new Error("private path or process detail"));
  const error: unknown = await verifyGuestSandboxReadiness().catch(error => error);
  expect(isGuestReadinessFailure(error)).toBe(true);
  expect(String(error) + JSON.stringify(error)).not.toContain("private");
  expect(disposeLinuxPrivateTree).toHaveBeenCalledExactlyOnceWith(directory);
});

test("a cleanup failure prevents ready even after successful command completion", async () => {
  vi.mocked(disposeLinuxPrivateTree).mockRejectedValue(new Error("private cleanup detail"));
  await expect(verifyGuestSandboxReadiness()).rejects.toThrow(guestReadinessFailureCode);
  expect(disposeLinuxPrivateTree).toHaveBeenCalledOnce();
});

test("scratch creation failure does not clean an uncreated directory", async () => {
  vi.mocked(mkdtemp).mockRejectedValue(new Error("private quota detail"));
  await expect(verifyGuestSandboxReadiness()).rejects.toThrow(guestReadinessFailureCode);
  expect(startLinuxSandbox).not.toHaveBeenCalled();
  expect(disposeLinuxPrivateTree).not.toHaveBeenCalled();
});

function supervisedProcess() {
  const stdout = new PassThrough(), stderr = new PassThrough();
  const status = new PassThrough(), marker = new PassThrough(), gate = new PassThrough();
  const monitor = Object.assign(new EventEmitter(), { pid: 401, stdout, stderr, kill: vi.fn(),
    stdio: [null, stdout, stderr, null, status, marker, gate] });
  const pin = { close: vi.fn(async () => {}) } as unknown as FileHandle;
  const clean = vi.fn(async () => {});
  vi.mocked(pinNamespace).mockResolvedValue(pin);
  vi.mocked(waitForNamespaceExit).mockResolvedValue(undefined);
  const startup = superviseLinuxChild(monitor as unknown as ChildProcess, Date.now() + 10_000, undefined,
    "/abot-sandbox.slice/run-readiness.scope", clean);
  const gateReceived = new Promise<string>(resolve => gate.once("data", (data: Buffer) => resolve(data.toString())));
  return { monitor, status, marker, gateReceived, startup, clean, pin };
}

test.each([true, false])("real supervisor requires an authenticated completion receipt for readiness: receipt=%s", async receipt => {
  const f = supervisedProcess();
  vi.mocked(startLinuxSandbox).mockReturnValue(f.startup);
  const result = verifyGuestSandboxReadiness().then(() => undefined, (error: unknown) => error);
  await vi.waitFor(() => expect(startLinuxSandbox).toHaveBeenCalledOnce());
  f.status.write('{"child-pid":402}\n');
  expect(await f.gateReceived).toBe("run\n");
  f.marker.write("R");
  await f.startup;
  expect(disposeLinuxPrivateTree).not.toHaveBeenCalled();
  if (receipt) f.status.write('{"exit-code":0}\n');
  f.monitor.emit("close", 0, null);
  const error = await result;
  if (receipt) expect(error).toBeUndefined();
  else expect(isGuestReadinessFailure(error)).toBe(true);
  expect(f.clean).toHaveBeenCalledOnce();
  expect(f.clean.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(disposeLinuxPrivateTree).mock.invocationCallOrder[0]);
  expect(disposeLinuxPrivateTree).toHaveBeenCalledExactlyOnceWith(directory);
});
