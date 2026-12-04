import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runManagedGuest } from "../command-sandbox/bridge/client.js";
import * as warmth from "../command-sandbox/host/wsl-keep-warm.js";
import { acquireWindowsSandboxCommand } from "../command-sandbox/host/wsl-runtime-command.js";
import { windowsSandboxWorkerInvocation } from "../command-sandbox/host/wsl-runtime-launcher.js";

vi.mock("../command-sandbox/host/wsl-runtime-launcher.js", () => ({windowsSandboxWorkerInvocation: vi.fn()}));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

function owner(script: string) {
  vi.mocked(windowsSandboxWorkerInvocation).mockResolvedValue({
    file: process.execPath, args: ["-e", script], env: {}, cwd: homedir(),
  });
}
const target = {registration: "{01234567-89ab-cdef-0123-456789abcdef}", installation: "1".repeat(64), uid: 20888};
const ack = '{"ready":true}\n';

test("leaves a coalesced first guest frame intact and uses the held transport to run", async () => {
  const frame = JSON.stringify({type: "stdout", data: Buffer.from("guest").toString("base64")}) + "\n";
  const done = JSON.stringify({type: "done", exitCode: 0, omitted: 0, timedOut: false}) + "\n";
  owner([
    `process.stdout.write(${JSON.stringify(ack + frame)});`,
    'require("node:readline").createInterface({input:process.stdin}).on("line", line => {',
    ` if (JSON.parse(line).type === "run") process.stdout.write(${JSON.stringify(done)}, () => process.exit(0));`,
    '});',
  ].join("\n"));
  const signal = AbortSignal.timeout(5_000);
  const acquired = await acquireWindowsSandboxCommand(signal);
  try {
    const child = runManagedGuest(acquired, {directory: join(homedir(), "fixture"), baseline: {directories: new Map(), files: new Map()}},
      undefined, {command: "placeholder", relativeCwd: ".", timeoutMs: 5_000, signal});
    const chunks: Buffer[] = [];
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stderr.resume();
    await expect(child.completion).resolves.toEqual({exitCode: 0, omitted: 0, changes: []});
    expect(Buffer.concat(chunks).toString()).toBe("guest");
    expect(windowsSandboxWorkerInvocation).toHaveBeenCalledWith("command-warm");
    expect(acquired.openWarm).toBeUndefined();
  } finally { await acquired.release(); }
});

test("binds a validated owner target without consuming the first guest frame or starting the window", async () => {
  const client = {renew: vi.fn(), close: vi.fn()};
  const open = vi.spyOn(warmth, "openBridgedWindowsGuestWarm").mockResolvedValue(client);
  const frame = JSON.stringify({ready: true, warm: {...target, uid: 29999}}) + "\n";
  const ownerHandshake = JSON.stringify({ready: true, warm: target}) + "\n";
  owner(`process.stdout.write(${JSON.stringify(ownerHandshake + frame)}); process.stdin.resume()`);
  const acquired = await acquireWindowsSandboxCommand(AbortSignal.timeout(5_000));
  try {
    expect(open).not.toHaveBeenCalled();
    expect(acquired.transport.stdout.read().toString()).toBe(frame);
    const signal = AbortSignal.timeout(1_000);
    await expect(acquired.openWarm!(signal)).resolves.toBe(client);
    expect(open).toHaveBeenCalledExactlyOnceWith(target, signal);
    expect(client.renew).not.toHaveBeenCalled();
  } finally { await acquired.release(); }
});

test.each([
  ['{"error":"sandbox_helper_update_required"}\n', "sandbox_helper_update_required"],
  ['{"error":"wsl_policy_required"}\n', "wsl_policy_required"],
  ['{"error":"wsl_guest_stopped"}\n', "wsl_guest_stopped"],
  ['{"error":"private diagnostic"}\n', "sandbox_windows_worker_failed"],
  ['{"ready":true,"extra":true}\n', "sandbox_windows_worker_failed"],
  [JSON.stringify({ready: true, warm: {...target, uid: "root"}}) + "\n", "sandbox_windows_worker_failed"],
  [JSON.stringify({ready: true, warm: {...target, command: "extra"}}) + "\n", "sandbox_windows_worker_failed"],
  [JSON.stringify({ready: true, warm: target, extra: 1}) + "\n", "sandbox_windows_worker_failed"],
  ["x".repeat(257), "sandbox_windows_worker_failed"],
])("requires a bounded successful handshake before handing off the transport", async (reply, code) => {
  owner(`process.stdout.write(${JSON.stringify(reply)}); process.stdin.resume()`);
  await expect(acquireWindowsSandboxCommand(AbortSignal.timeout(5_000))).rejects.toThrow(code);
});

test("releases the already verified owner on staging failure before the guest receives any project data", async () => {
  owner(`process.stdout.write(${JSON.stringify(ack)}); process.stdin.on("data", () => process.exit(9)); process.stdin.resume()`);
  const acquired = await acquireWindowsSandboxCommand(AbortSignal.timeout(5_000));
  await acquired.release();
  await expect(acquired.transport.closed).resolves.toBe(0);
});

test("an aborted acquisition leaves no waiting owner", async () => {
  owner("process.stdin.resume()");
  const controller = new AbortController();
  const acquiring = acquireWindowsSandboxCommand(controller.signal);
  const rejected = expect(acquiring).rejects.toThrow("cancelled");
  setTimeout(() => controller.abort(new Error("cancelled")), 25);
  await rejected;
});
