import { afterEach, beforeEach, expect, test, vi } from "vitest";

const f = vi.hoisted(() => ({
  kernel: "6.6-microsoft-standard-WSL2", container: false, marker: vi.fn(),
  run: vi.fn(), acquire: vi.fn(), nativeSetup: vi.fn(), nativeLock: vi.fn(), schedule: vi.fn(),
}));
vi.mock("node:fs", async original => ({...await original<typeof import("node:fs")>(), lstatSync: f.marker}));
vi.mock("../../computer-access/host-observation.js", async original => ({
  ...await original<typeof import("../../computer-access/host-observation.js")>(),
  readSystemHostFacts: () => ({platform: process.platform, kernelRelease: f.kernel, containerMarker: f.container}),
}));
vi.mock("../command-sandbox/host/wsl-runtime-control.js", () => ({callWindowsSandboxWorker: f.run}));
vi.mock("../command-sandbox/host/wsl-runtime-command.js", () => ({acquireWindowsSandboxCommand: f.acquire}));
vi.mock("../command-sandbox/host/linux-setup.js", async original => ({
  ...await original<typeof import("../command-sandbox/host/linux-setup.js")>(), prepareNativeLinuxSandbox: f.nativeSetup,
}));
vi.mock("../command-sandbox/host/setup-lock.js", () => ({withSandboxSetupLock: f.nativeLock}));
vi.mock("../command-sandbox/host/automatic-maintenance-scheduler.js", () => ({scheduleSandboxAutoUpdate: f.schedule}));

const ready = {platform: "linux", windowsSandboxFromWsl: true, state: "ready", message: "Verified by Windows."};
const api = () => import("../command-sandbox/host/readiness.js");

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("process", {...process, platform: "linux", arch: "x64", getuid: () => 1000});
  f.kernel = "6.6-microsoft-standard-WSL2";
  f.container = false;
});
afterEach(() => vi.unstubAllGlobals());

test("a failed Linux attempt without an installed helper routes setup, checks and commands to the same Windows owner", async () => {
  const {describeSandboxHost, setupSandboxHost, updateSandboxHost, getManagedGuestInvocation, readPassiveSandboxPreparation} = await api();
  f.run.mockImplementation(async (op, report) => {
    if (op === "passive") return {state: "idle"};
    if (op === "setup") report("wsl_import");
    return ready;
  });
  await expect(describeSandboxHost()).resolves.toEqual(ready);
  await expect(setupSandboxHost()).resolves.toEqual(ready);
  await expect(readPassiveSandboxPreparation()).resolves.toMatchObject({state: "finished", status: ready});
  await expect(updateSandboxHost()).resolves.toEqual(ready);
  const borrowed = {transport: {}, release: vi.fn()};
  const signal = new AbortController().signal;
  f.acquire.mockResolvedValue(borrowed);
  await expect(getManagedGuestInvocation(signal)).resolves.toBe(borrowed);
  expect(f.acquire).toHaveBeenCalledWith(signal);
  expect(f.run.mock.calls.map(([op]) => op)).toEqual(["status", "setup", "passive", "update"]);
  expect(f.marker).toHaveBeenCalledWith("/usr/local/lib/abot-sandbox/installation-1000", {throwIfNoEntry: false});
  expect(f.nativeSetup).not.toHaveBeenCalled();
  expect(f.nativeLock).not.toHaveBeenCalled();
});

test("a passive read started before setup cannot overwrite its Windows readiness result", async () => {
  const {readPassiveSandboxPreparation, setupSandboxHost, describeSandboxHost} = await api();
  let finish!: (value: unknown) => void;
  let completeSetup!: (value: unknown) => void;
  f.run.mockImplementation((op: string) => new Promise(resolve => {
    if (op === "passive") finish = resolve;
    if (op === "setup") completeSetup = resolve;
  }));
  const oldRead = readPassiveSandboxPreparation();
  const setup = setupSandboxHost();
  expect(setupSandboxHost()).toBe(setup);
  expect(describeSandboxHost()).toBe(setup);
  await Promise.resolve();
  await expect(readPassiveSandboxPreparation()).resolves.toMatchObject({state: "preparing"});
  completeSetup(ready);
  await setup;
  finish({state: "checked", status: {...ready, state: "setup_required", updateAvailable: true}});
  await expect(oldRead).resolves.toMatchObject({state: "finished", status: ready});
});

test("a missing Windows component offers the web setup action and cannot grant command access", async () => {
  f.run.mockRejectedValue(new Error("wsl_windows_node_unavailable"));
  f.acquire.mockRejectedValue(new Error("wsl_windows_node_unavailable"));
  const {describeSandboxHost, getManagedGuestInvocation, readPassiveSandboxPreparation} = await api();
  const status = {state: "setup_required", windowsSandboxFromWsl: true, message: expect.stringContaining("Prepare sandbox")};
  await expect(readPassiveSandboxPreparation()).resolves.toMatchObject({state: "checked", status});
  await expect(describeSandboxHost()).resolves.toMatchObject(status);
  await expect(getManagedGuestInvocation()).rejects.toThrow("sandbox_guest_unavailable");
  expect(f.nativeSetup).not.toHaveBeenCalled();
});

test("automatic maintenance uses the Windows installation's own opt-in and reports verified results", async () => {
  const prefs = await import("../command-sandbox/host/auto-update-preference.js");
  const {runAutomaticSandboxMaintenance, readSandboxPreparation} = await api();
  f.run.mockImplementation(async op => op === "auto" ? ready : {available: true, enabled: true});
  await prefs.setSandboxAutoUpdate(true);
  expect(f.schedule).toHaveBeenCalledOnce();
  await expect(prefs.readSandboxAutoUpdate()).resolves.toEqual({available: true, enabled: true});
  await expect(runAutomaticSandboxMaintenance()).resolves.toEqual(ready);
  expect(readSandboxPreparation()).toMatchObject({state: "finished", status: ready, operation: "update"});
  await prefs.setSandboxAutoUpdate(false);
  expect(f.run.mock.calls.map(([op]) => op)).toEqual(["enable", "preference", "auto", "disable"]);
});

test.each(["darwin", "win32", "freebsd"] as const)("%s never inspects Linux markers or selects the WSL provider", async platform => {
  vi.stubGlobal("process", {...process, platform});
  const {usesManagedWindowsSandbox} = await import("../command-sandbox/host/wsl-runtime-provider.js");
  expect(usesManagedWindowsSandbox()).toBe(false);
  expect(f.marker).not.toHaveBeenCalled();
});

test("native Linux, containers, and a pre-existing Linux installation retain their original owner", async () => {
  const {usesManagedWindowsSandbox} = await import("../command-sandbox/host/wsl-runtime-provider.js");
  f.kernel = "6.11.0-generic";
  expect(usesManagedWindowsSandbox()).toBe(false);
  f.kernel = "6.6-microsoft-standard-WSL2";
  f.container = true;
  expect(usesManagedWindowsSandbox()).toBe(false);
  expect(f.marker).not.toHaveBeenCalled();
  f.container = false;
  f.marker.mockReturnValue({});
  expect(usesManagedWindowsSandbox()).toBe(false);
  f.marker.mockImplementation(() => { throw new Error("permission denied"); });
  expect(usesManagedWindowsSandbox()).toBe(false);
});
