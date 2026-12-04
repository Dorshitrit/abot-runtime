import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { openWindowsGuestWarm, openBridgedWindowsGuestWarm, parseWindowsWarmTarget } from "../command-sandbox/host/wsl-keep-warm.js";
import { wslIdleWindowProgram } from "../command-sandbox/host/wsl-idle-window.js";
import { scopedArgs } from "../command-sandbox/host/systemd.js";

vi.mock("node:child_process", () => ({spawn: vi.fn()}));
vi.mock("../command-sandbox/host/process.js", () => ({
  hostEnvironment: () => ({PATH: "system32-only"}), systemTool: () => "verified-wsl.exe",
}));
vi.mock("../command-sandbox/host/wsl-runtime-interop.js", () => ({
  interopEnvironment: () => ({LANG: "C"}), interopWslExecutable: async () => "/trusted/wsl.exe",
}));
const target = {registration: "{12345678-1234-1234-1234-123456789abc}", installation: "9".repeat(64), uid: 20000};
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

test.each(["win32", "linux"] as const)("opens an independent %s client at admission and renews only on success", async platform => {
  vi.stubGlobal("process", {...process, platform});
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {stdin, unref: vi.fn()});
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const signal = new AbortController().signal;
  const native = platform === "win32";
  const client = native ? openWindowsGuestWarm(target, signal) : await openBridgedWindowsGuestWarm(target, signal);
  expect(spawn).toHaveBeenCalledExactlyOnceWith(native ? "verified-wsl.exe" : "/trusted/wsl.exe", [
    "--distribution-id", target.registration, "--user", "abot", "--cd", "/", "--exec",
    ...scopedArgs(target.uid, ["/usr/bin/python3", "-I", "-c", wslIdleWindowProgram, target.installation, String(target.uid)]),
  ], {env: native ? {PATH: "system32-only"} : {LANG: "C"}, cwd: native ? undefined : "/", detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"]});
  expect(child.unref).toHaveBeenCalledOnce();
  expect(stdin.read()).toBeNull();
  client!.renew(); client!.close();
  expect(stdin.read().toString()).toBe("1");
});

test("failure or cancellation closes the provisional client without renewing", () => {
  vi.stubGlobal("process", {...process, platform: "win32"});
  const ctl = new AbortController();
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {stdin, unref: vi.fn()});
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const client = openWindowsGuestWarm(target, ctl.signal);
  ctl.abort(); client?.renew();
  expect(stdin.writableEnded).toBe(true);
  expect(stdin.read()).toBeNull();
  expect(openWindowsGuestWarm(target, ctl.signal)).toBeUndefined();
  expect(spawn).toHaveBeenCalledTimes(1);
});

test("rejects malformed targets and never opens a native keeper on other platforms", () => {
  vi.stubGlobal("process", {...process, platform: "darwin"});
  expect(openWindowsGuestWarm(target, new AbortController().signal)).toBeUndefined();
  for (const invalid of [{...target, registration: "ABot-Sandbox"}, {...target, installation: "unknown"},
    {...target, uid: 0}, {...target, uid: 2**32}, {...target, extra: 1}, {}]) expect(parseWindowsWarmTarget(invalid)).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
});
