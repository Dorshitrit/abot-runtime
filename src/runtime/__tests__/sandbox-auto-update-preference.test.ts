import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const fixture = vi.hoisted(() => ({home: "", installed: vi.fn(), schedule: vi.fn()}));
vi.mock("../command-sandbox/host/wsl-runtime-provider.js", () => ({usesManagedWindowsSandbox: () => false}));
vi.mock("../command-sandbox/host/process.js", () => ({hostHome: () => fixture.home}));
vi.mock("../command-sandbox/host/helper-update.js", () => ({isExistingSandboxInstallation: fixture.installed}));
vi.mock("../command-sandbox/host/automatic-maintenance-scheduler.js", () => ({scheduleSandboxAutoUpdate: fixture.schedule}));
// Avoid spawning Windows PowerShell when running this file on Windows.
vi.mock("../local-host/windows-private-access.js", () => ({verifyWindowsPrivateAccess: vi.fn()}));

const preferences = () => import("../command-sandbox/host/auto-update-preference.js");
const identity = "a".repeat(64);
const identityPath = () => join(fixture.home, "identity");
const preferencePath = () => join(fixture.home, "auto-update.json");

beforeEach(async () => {
  fixture.home = await realpath(await mkdtemp(join(tmpdir(), "abot-auto-update-preference-")));
  await writeFile(identityPath(), identity, {mode: 0o600});
  fixture.installed.mockReset().mockResolvedValue(true);
  fixture.schedule.mockReset();
});
afterEach(async () => {
  await rm(fixture.home, {recursive: true, force: true});
  vi.resetModules();
});

test("reads default to off and never schedule maintenance; opt-in persists and schedules immediately", async () => {
  const first = await preferences();
  expect(await first.readSandboxAutoUpdate()).toEqual({available: true, enabled: false});
  expect(fixture.installed).toHaveBeenCalledWith(identity, true);
  expect(await first.sandboxAutoUpdateEnabled()).toBe(false);
  expect(fixture.schedule).not.toHaveBeenCalled();
  await expect(readFile(preferencePath())).rejects.toMatchObject({code: "ENOENT"});

  await first.setSandboxAutoUpdate(true);
  expect(fixture.installed).toHaveBeenCalledWith(identity, false);
  expect(fixture.schedule).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(preferencePath(), "utf8"))).toEqual({identity, enabled: true});
  vi.resetModules();
  const reloaded = await preferences();
  expect(await reloaded.readSandboxAutoUpdate()).toEqual({available: true, enabled: true});
  expect(await reloaded.sandboxAutoUpdateEnabled()).toBe(true);
  await reloaded.setSandboxAutoUpdate(false);
  vi.resetModules();
  expect(await (await preferences()).sandboxAutoUpdateEnabled()).toBe(false);
  expect(JSON.parse(await readFile(preferencePath(), "utf8"))).toEqual({identity, enabled: false});
  expect(fixture.schedule).toHaveBeenCalledTimes(1);
});

test("an old installation's grant does not transfer to a replacement", async () => {
  const prefs = await preferences();
  await prefs.setSandboxAutoUpdate(true);
  await writeFile(identityPath(), "b".repeat(64));
  vi.resetModules();
  const reloaded = await preferences();
  expect(await reloaded.readSandboxAutoUpdate()).toEqual({available: true, enabled: false});
  expect(await reloaded.sandboxAutoUpdateEnabled()).toBe(false);
  expect(fixture.schedule).toHaveBeenCalledTimes(1);
});

test("a missing installation or failed ownership verification cannot enable or schedule maintenance", async () => {
  const prefs = await preferences();
  fixture.installed.mockResolvedValue(false);
  expect(await prefs.readSandboxAutoUpdate()).toEqual({available: false, enabled: false});
  await expect(prefs.setSandboxAutoUpdate(true)).rejects.toThrow("sandbox_auto_update_unavailable");
  fixture.installed.mockRejectedValue(new Error("host_storage_untrusted"));
  await expect(prefs.setSandboxAutoUpdate(true)).rejects.toThrow("host_storage_untrusted");
  await rm(identityPath());
  await expect(prefs.setSandboxAutoUpdate(true)).rejects.toThrow("sandbox_auto_update_unavailable");
  await expect(readFile(preferencePath())).rejects.toMatchObject({code: "ENOENT"});
  expect(fixture.schedule).not.toHaveBeenCalled();
});
