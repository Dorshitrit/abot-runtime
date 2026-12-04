import { afterEach, expect, test, vi } from "vitest";
import { systemShellOnWindowsDrive } from "../command-sandbox/host/wsl-runtime-interop.js";
import { windowsWorkerProcess } from "../command-sandbox/host/wsl-runtime-powershell.js";
import { windowsSandboxWorkerInvocation } from "../command-sandbox/host/wsl-runtime-launcher.js";
import * as interop from "../command-sandbox/host/wsl-runtime-interop.js";
import * as powershell from "../command-sandbox/host/wsl-runtime-powershell.js";
import * as processHost from "../command-sandbox/host/process.js";
import * as wslVersion from "../command-sandbox/host/wsl-version.js";
import * as cache from "../command-sandbox/host/wsl-windows-node.js";

afterEach(() => vi.restoreAllMocks());
const path = "/disks/Windows Drive/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const mount = "100 52 0:25 / /disks/Windows\\040Drive rw - 9p C:\\134 rw,aname=drvfs;path=C:\\;";
test("bootstrap accepts a genuine Windows system path through a custom automount but refuses a substituted mount", () => {
  expect(systemShellOnWindowsDrive(path, mount)).toBe(true);
  for (const inventory of [mount.replace("C:\\134", "D:\\134"), mount.replace("aname=drvfs", "aname=other"),
    mount.replace(" / /disks", " /subtree /disks"), mount + "\n101 100 0:45 / /disks/Windows\\040Drive/Windows/System32 rw - ext4 /dev/sda rw"]) {
    expect(systemShellOnWindowsDrive(path, inventory)).toBe(false);
  }
  expect(systemShellOnWindowsDrive(path.replace("System32", "SystemMine"), mount)).toBe(false);
});

test("invalid operation and implicit provisioning requests fail before interop discovery", async () => {
  const resolve = vi.spyOn(interop, "interopPowerShell");
  await expect(windowsSandboxWorkerInvocation("--eval")).rejects.toThrow("sandbox_worker_arguments");
  await expect(windowsSandboxWorkerInvocation("passive", true)).rejects.toThrow("sandbox_worker_arguments");
  expect(resolve).not.toHaveBeenCalled();
});

test.each(["setup", "status", "update", "command", "command-warm"])("%s reports an old WSL version even when Windows interop is unreachable", async operation => {
  vi.spyOn(wslVersion, "assertRunningWslVersion").mockRejectedValue(new Error("wsl_update_required"));
  const shell = vi.spyOn(interop, "interopPowerShell").mockRejectedValue(new Error("wsl_windows_interop_unavailable"));
  await expect(windowsSandboxWorkerInvocation(operation, operation === "setup")).rejects.toThrow("wsl_update_required");
  expect(shell).not.toHaveBeenCalled();
});

test.each(["passive", "preference", "enable", "disable", "auto"])("%s leaves the running WSL version unprobed", async operation => {
  const version = vi.spyOn(wslVersion, "assertRunningWslVersion").mockRejectedValue(new Error("wsl_update_required"));
  vi.spyOn(interop, "interopPowerShell").mockRejectedValue(new Error("wsl_windows_interop_unavailable"));
  await expect(windowsSandboxWorkerInvocation(operation)).rejects.toThrow("wsl_windows_interop_unavailable");
  expect(version).not.toHaveBeenCalled();
});

test.each([["passive", false], ["setup", true]] as const)("uses the private executable and permits local Store provisioning only in explicit setup (%s)", async (operation, provision) => {
  vi.spyOn(wslVersion, "assertRunningWslVersion").mockResolvedValue(undefined);
  const shell = "/trusted/windows/powershell.exe", bundle = "C:\\Package Files\\bundle.mjs";
  vi.spyOn(interop, "interopPowerShell").mockResolvedValue(shell);
  vi.spyOn(interop, "windowsSandboxBundle").mockResolvedValue(bundle);
  vi.spyOn(interop, "windowsPath").mockImplementation(async (_path, flag) => flag === "-u" ? "/registered/store/node.exe" : "C:\\private\\node.exe");
  vi.spyOn(powershell, "discoverWindowsNode").mockResolvedValue({arch: "arm64", engine: "C:\\Store\\node.exe"});
  const provisioned = vi.spyOn(cache, "privateWindowsNode").mockResolvedValue("/private/node.exe");
  const invoke = vi.spyOn(powershell, "windowsWorkerProcess").mockReturnValue({file: shell, args: [], env: {}});
  await windowsSandboxWorkerInvocation(operation, provision);
  expect(provisioned).toHaveBeenCalledWith("arm64", provision, provision ? "/registered/store/node.exe" : undefined);
  expect(invoke).toHaveBeenCalledWith(shell, "C:\\private\\node.exe", bundle, operation);
});

test("a disabled Store service after a successful Windows architecture query permits the pinned setup fallback", async () => {
  const run = vi.spyOn(processHost, "runHost").mockResolvedValueOnce("arm64\r\n").mockRejectedValueOnce(new Error("Appx service unavailable"));
  await expect(powershell.discoverWindowsNode("/system-shell", true)).resolves.toEqual({arch: "arm64"});
  expect(run).toHaveBeenCalledTimes(2);
  run.mockReset().mockResolvedValueOnce("x64\r\n");
  await expect(powershell.discoverWindowsNode("/system-shell", false)).resolves.toEqual({arch: "x64"});
  expect(run).toHaveBeenCalledOnce();
});

test("Unicode quotes, spaces and PowerShell syntax in legitimate paths reach native argv only as encoded data", () => {
  const file = String.raw`C:\fixtures\project ’ apostrophe ' $foo & ` + "x.mjs";
  const engine = String.raw`C:\Program Files\’node'\bin.exe`;
  const plan = windowsWorkerProcess("/system-shell", engine, file, "status");
  const script = Buffer.from(plan.args.at(-1)!, "base64").toString("utf16le");
  expect(script).not.toContain(file);
  expect(script).not.toContain(engine);
  expect(script).toContain(Buffer.from(engine).toString("base64"));
  expect(script).toContain(Buffer.from('"' + file + '" sandbox-owner status').toString("base64"));
});
