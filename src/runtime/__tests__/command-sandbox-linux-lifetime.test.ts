import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { FileHandle } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { beforeEach, expect, test, vi } from "vitest";
import { pinNamespace, waitForNamespaceExit } from "../command-sandbox/linux/namespace.js";
import { superviseLinuxChild } from "../command-sandbox/linux/supervise.js";

vi.mock("../command-sandbox/linux/namespace.js", () => ({ pinNamespace: vi.fn(), waitForNamespaceExit: vi.fn() }));
beforeEach(() => { vi.resetAllMocks(); });

function fixture(input?: string) {
  const stdin = new PassThrough();
  const status = new PassThrough(), marker = new PassThrough(), gate = new PassThrough();
  const stdout = new PassThrough(), stderr = new PassThrough();
  const monitor = Object.assign(new EventEmitter(), { pid: 401, stdin, stdout, stderr, kill: vi.fn(),
    stdio: [stdin, stdout, stderr, null, status, marker, gate] });
  const clean = vi.fn(async () => {}), slice = "/abot-sandbox.slice/run-test.scope";
  const pin = { close: vi.fn(async () => {}) } as unknown as FileHandle;
  vi.mocked(pinNamespace).mockResolvedValue(pin);
  const startup = superviseLinuxChild(monitor as unknown as ChildProcess, Date.now() + 10_000, undefined, slice, clean, input);
  const gateReceived = new Promise<string>(resolve => gate.once("data", (data: Buffer) => resolve(data.toString())));
  async function ready() {
    status.write('{"child-pid":402}\n');
    expect(await gateReceived).toBe("run\n");
    expect(pinNamespace).toHaveBeenCalledWith(402, 401, slice);
    expect(stdin.writableEnded).toBe(false);
    expect(stdin.readableLength).toBe(0);
    marker.write("R");
    return startup;
  }
  return { monitor, clean, status, marker, ready, startup, pin, stdout, stderr };
}

test.each(["", " \tשלום 🌍\n$(date)\r\n"])("delivers exact bytes and EOF only after admission", async input => {
  const f = fixture(input);
  const child = await f.ready();
  const {stdin} = f.monitor;
  expect(stdin.writableEnded).toBe(true);
  expect(stdin.read() ?? Buffer.alloc(0)).toEqual(Buffer.from(input));
  stdin.emit("error", Object.assign(new Error("closed"), {code: "EPIPE"}));
  expect(f.monitor.kill).not.toHaveBeenCalled();
  f.status.write('{"exit-code":0}\n');
  f.monitor.emit("close", 0, null);
  await expect(child.completion).resolves.toEqual({exitCode: 0});
});

test("fails the command on an unexpected stdin write error", async () => {
  const f = fixture("input");
  const child = await f.ready();
  f.monitor.stdin.emit("error", Object.assign(new Error("write failed"), {code: "EIO"}));
  expect(f.monitor.kill).toHaveBeenCalledWith("SIGKILL");
  f.monitor.emit("close", null, "SIGKILL");
  await expect(child.completion).rejects.toThrow("sandbox_linux_stdin_failed");
});

test("requires pinned membership before startup and accepts an independently authenticated non-zero exit", async () => {
  const f = fixture();
  const child = await f.ready();
  f.status.write('{"exit-code":7}\n');
  f.monitor.emit("close", 7, null);
  await expect(child.completion).resolves.toEqual({ exitCode: 7 });
  expect(f.clean).toHaveBeenCalledOnce();
});

test("withholds cleanup and the result while a cancelled namespace is still present", async () => {
  const f = fixture();
  let release!: () => void;
  vi.mocked(waitForNamespaceExit).mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
  const child = await f.ready();
  const outcome = expect(child.completion).rejects.toThrow("sandbox_linux_cancelled");
  child.cancel();
  expect(f.monitor.kill).toHaveBeenCalledWith("SIGKILL");
  f.monitor.emit("close", null, "SIGKILL");
  await vi.waitFor(() => expect(waitForNamespaceExit).toHaveBeenCalledWith(f.pin));
  expect(f.clean).not.toHaveBeenCalled();
  release();
  await outcome;
  expect(f.clean).toHaveBeenCalledOnce();
});

test("refuses a zero launcher exit without a sandbox completion receipt", async () => {
  const f = fixture();
  vi.mocked(waitForNamespaceExit).mockResolvedValue(undefined);
  const child = await f.ready();
  const outcome = expect(child.completion).rejects.toThrow("sandbox_linux_completion_unconfirmed");
  f.monitor.emit("close", 0, null);
  await outcome;
  expect(waitForNamespaceExit).toHaveBeenCalledWith(f.pin);
});

test("does not grant the command access when the namespace identity is unconfirmed", async () => {
  const f = fixture();
  vi.mocked(pinNamespace).mockRejectedValue(new Error("missing"));
  const outcome = expect(f.startup).rejects.toThrow("sandbox_linux_namespace_unconfirmed");
  f.status.write('{"child-pid":402}\n');
  await vi.waitFor(() => expect(f.monitor.kill).toHaveBeenCalledWith("SIGKILL"));
  f.monitor.emit("close", null, "SIGKILL");
  await outcome;
  expect(waitForNamespaceExit).not.toHaveBeenCalled();
});

test("drains the native stream on cancellation even when the consumer stopped reading", async () => {
  const f = fixture();
  vi.mocked(waitForNamespaceExit).mockResolvedValue(undefined);
  const child = await f.ready();
  f.stdout.write(Buffer.alloc(256 * 1024));
  const ended = new Promise<void>(resolve => f.stdout.once("end", resolve));
  f.stdout.end(Buffer.from("tail"));
  child.cancel();
  await ended;
  const outcome = expect(child.completion).rejects.toThrow("sandbox_linux_cancelled");
  f.monitor.emit("close", null, "SIGKILL");
  await outcome;
  expect(f.clean).toHaveBeenCalledOnce();
});
