import { once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { runWindowsSandboxOwner } from "../../cli/sandbox-owner.js";
import { getNativeManagedGuestInvocation, describeSandboxHost, readSandboxPreparation, setupSandboxHost } from "../command-sandbox/host/readiness.js";
import { cancelScheduledSandboxAutoUpdate } from "../command-sandbox/host/automatic-maintenance-scheduler.js";
import { readSandboxAutoUpdate, setSandboxAutoUpdate } from "../command-sandbox/host/auto-update-preference.js";

vi.mock("../command-sandbox/host/readiness.js", () => ({
  getNativeManagedGuestInvocation: vi.fn(), describeSandboxHost: vi.fn(), readSandboxPreparation: vi.fn(), setupSandboxHost: vi.fn(),
  readPassiveSandboxPreparation: vi.fn(), runAutomaticSandboxMaintenance: vi.fn(), updateSandboxHost: vi.fn(),
}));
vi.mock("../command-sandbox/host/automatic-maintenance-scheduler.js", () => ({cancelScheduledSandboxAutoUpdate: vi.fn()}));
vi.mock("../command-sandbox/host/auto-update-preference.js", () => ({readSandboxAutoUpdate: vi.fn(), setSandboxAutoUpdate: vi.fn()}));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => { Object.defineProperty(process, "platform", platform); vi.resetAllMocks(); });
const onWindows = () => Object.defineProperty(process, "platform", {value: "win32"});

function open(args: string[]) {
  const input = new PassThrough(), output = new PassThrough(), diagnostic = new PassThrough();
  const done = runWindowsSandboxOwner(args, input, output, diagnostic);
  return {input, output, diagnostic, done};
}

const ready = {platform: "win32", state: "ready", message: "verified"} as const;

test("returns only the native operation result and fixed progress from explicit setup", async () => {
  onWindows();
  vi.mocked(setupSandboxHost).mockResolvedValue(ready);
  vi.mocked(readSandboxPreparation).mockReturnValue({state: "preparing", message: "Importing the private sandbox distribution into WSL 2."});
  const setup = open(["setup"]);
  await expect(setup.done).resolves.toBe(0);
  expect(setup.output.read().toString()).toBe(JSON.stringify(ready) + "\n");
  expect(setup.diagnostic.read().toString()).toBe("ABOT_PHASE wsl_import\n");
  expect(getNativeManagedGuestInvocation).not.toHaveBeenCalled();
});

test("rejects unsupported platforms, arbitrary operations and extra arguments before dispatch", async () => {
  Object.defineProperty(process, "platform", {value: "linux"});
  const linux = open(["setup"]);
  await expect(linux.done).resolves.toBe(1);
  onWindows();
  for (const args of [["setup", "extra"], ["C:\\Windows\\notepad.exe"], ["command", "--args"], []]) {
    const invalid = open(args);
    await expect(invalid.done).resolves.toBe(1);
    expect(invalid.output.read().toString()).toBe('{"error":"sandbox_windows_worker_failed"}\n');
  }
  expect(setupSandboxHost).not.toHaveBeenCalled();
  expect(getNativeManagedGuestInvocation).not.toHaveBeenCalled();
});

test("returns only known preference and status data or fixed errors", async () => {
  onWindows();
  vi.mocked(describeSandboxHost).mockRejectedValue(new Error("private pathname"));
  const status = open(["status"]);
  await expect(status.done).resolves.toBe(1);
  expect(status.output.read().toString()).toBe('{"error":"sandbox_windows_worker_failed"}\n');
  vi.mocked(readSandboxAutoUpdate).mockResolvedValue({available: true, enabled: true});
  const enabled = open(["enable"]);
  await expect(enabled.done).resolves.toBe(0);
  expect(setSandboxAutoUpdate).toHaveBeenCalledWith(true);
  expect(cancelScheduledSandboxAutoUpdate).toHaveBeenCalledOnce();
  expect(JSON.parse(enabled.output.read().toString())).toEqual({available: true, enabled: true});
});

test("acknowledges only a verified invocation, relays its bytes and releases the Windows lease", async () => {
  let verified!: () => void;
  const gate = new Promise<void>(resolve => { verified = resolve; });
  const release = vi.fn(async () => {});
  vi.mocked(getNativeManagedGuestInvocation).mockImplementation(async () => {
    await gate;
    return {file: process.execPath, args: ["-e", 'process.stdin.once("data", b => process.stdout.write(b, () => process.exit(0)))'], env: {}, release};
  });
  onWindows();
  const worker = open(["command"]);
  // Spawn the byte-oriented fixture using the test machine's actual platform.
  Object.defineProperty(process, "platform", platform);
  expect(worker.output.read()).toBeNull();
  expect(release).not.toHaveBeenCalled();
  const ack = once(worker.output, "readable");
  verified();
  await ack;
  expect(worker.output.read().toString()).toBe('{"ready":true}\n');
  const bytes = Buffer.from([0, 10, 13, 129, 255]);
  worker.input.write(bytes);
  await expect(worker.done).resolves.toBe(0);
  expect(worker.output.read()).toEqual(bytes);
  expect(release).toHaveBeenCalledOnce();
});

test("client EOF releases a verified command before it receives a workspace", async () => {
  const release = vi.fn(async () => {});
  const keepWarm = vi.fn(async () => {});
  vi.mocked(getNativeManagedGuestInvocation).mockImplementation(async () => ({
    file: process.execPath, args: ["-e", "process.stdin.resume()"], env: {}, release, keepWarm,
  }));
  onWindows();
  const worker = open(["command"]);
  Object.defineProperty(process, "platform", platform);
  await once(worker.output, "readable");
  expect(worker.output.read().toString()).toBe('{"ready":true}\n');
  worker.input.end();
  await expect(worker.done).resolves.toBe(1);
  expect(release).toHaveBeenCalledOnce();
  expect(worker.output.read()).toBeNull();
  expect(keepWarm).not.toHaveBeenCalled();
});

const warmTarget = {registration: "{01234567-89ab-cdef-0123-456789abcdef}", installation: "a".repeat(64), uid: 20001};

test.each([
  {operation: "command-warm", target: warmTarget, expected: {ready: true, warm: warmTarget}},
  {operation: "command-warm", target: undefined, expected: {ready: true}},
  {operation: "command", target: warmTarget, expected: {ready: true}},
])("only the opt-in owner handshake exposes its attested target: $operation", async ({operation, target, expected}) => {
  const keepWarm = vi.fn(async () => {});
  const release = vi.fn(async () => {});
  const frame = JSON.stringify({type: "done", exitCode: 0, timedOut: false, omitted: 0}) + "\n";
  const fixture = 'process.stdin.once("data", () => process.stdout.write(process.argv[1], () => process.exit(0)))';
  vi.mocked(getNativeManagedGuestInvocation).mockImplementation(async () => ({
    file: process.execPath, args: ["-e", fixture, frame], env: {}, release, keepWarm, warmTarget: target,
  }));
  onWindows();
  const worker = open([operation]);
  Object.defineProperty(process, "platform", platform);
  await once(worker.output, "readable");
  expect(worker.output.read().toString()).toBe(JSON.stringify(expected) + "\n");
  worker.input.write("go");
  await expect(worker.done).resolves.toBe(0);
  expect(worker.output.read().toString()).toBe(frame);
  expect(keepWarm).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});
