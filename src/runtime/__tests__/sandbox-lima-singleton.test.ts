import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test as fixtureTest, vi } from "vitest";
import { prepareLima } from "../command-sandbox/host/lima.js";
import { inspectSandboxHelperUpdate, recordVerifiedSandboxHelper } from "../command-sandbox/host/helper-update.js";
import { updateLimaHelper } from "../command-sandbox/host/lima-helper-update.js";
import { withSandboxSetupLock } from "../command-sandbox/host/setup-lock.js";

const fixture = vi.hoisted(() => ({root: "", tool: vi.fn(), run: vi.fn()}));
vi.mock("../command-sandbox/host/lima-release.js", () => ({limaTool: fixture.tool}));
vi.mock("../command-sandbox/host/process.js", async original => ({
  ...await original<typeof import("../command-sandbox/host/process.js")>(),
  hostHome: () => fixture.root, limaHome: () => join(fixture.root, "lima"), hostEnvironment: () => ({}), runHost: fixture.run,
}));
const identity = "1".repeat(64), entry = Buffer.from("fixture helper");
const home = () => join(fixture.root, "lima");
const vm = () => join(home(), "abot-sandbox");
const disk = () => join(vm(), "disk");
// Lima validates POSIX file ownership and permissions. Windows uses WSL's ACL fixtures.
const test = fixtureTest.skipIf(process.platform === "win32");

beforeEach(async () => {
  vi.resetAllMocks();
  fixture.root = await realpath(await mkdtemp(join(tmpdir(), "abot-lima-singleton-")));
  await mkdir(home(), {mode:0o700});
  fixture.tool.mockResolvedValue("fixture-only");
  fixture.run.mockImplementation(async (_command, {input, stage}) => {
    if (stage === "lima_create") {
      await mkdir(vm(), {mode:0o700});
      await writeFile(join(vm(), "lima.yaml"), input, {mode:0o600});
    } else if (stage === "lima_inspect") return ["abot-sandbox", "Stopped", "vz", vm()].join("\n");
    else if (stage === "lima_start") {
      try { await writeFile(disk(), "same fixture disk", {mode:0o600, flag:"wx"}); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    } else throw new Error("unexpected fixture stage " + stage);
    return "";
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await rm(fixture.root, {recursive:true, force:true}); });

test.each(["old-disk", "renamed-instance", "detached-image", "instance-link"])("a %s in the private Lima root prevents a second allocation", async kind => {
  if (kind === "detached-image") await writeFile(join(home(), "backup.qcow2"), "old");
  else if (kind === "instance-link") await symlink("unavailable", join(home(), "old-vm"), "dir");
  else {
    const sibling = join(home(), "legacy");
    await mkdir(sibling);
    await writeFile(join(sibling, kind === "old-disk" ? "diffdisk" : "lima.yaml"), "keep");
  }
  await expect(prepareLima(identity, entry)).rejects.toThrow("lima_sandbox_disk_exists");
  expect(fixture.tool).not.toHaveBeenCalled();
  expect(fixture.run).not.toHaveBeenCalled();
  await expect(lstat(vm())).rejects.toMatchObject({code:"ENOENT"});
});

test("ordinary notes and Lima metadata allow first setup; later prepare reuses the owned disk", async () => {
  const cache = join(home(), "_config");
  await mkdir(cache);
  await writeFile(join(cache, "lima.yaml"), "metadata");
  await writeFile(join(home(), "readme.txt"), "notes");
  await prepareLima(identity, entry);
  const inode = (await lstat(disk())).ino;
  // An existing canonical disk is usable even with an unrelated old copy.
  const old = join(home(), "older");
  await mkdir(old); await writeFile(join(old, "disk"), "different");
  await prepareLima(identity, entry);
  expect((await lstat(disk())).ino).toBe(inode);
  expect(await readFile(disk(), "utf8")).toBe("same fixture disk");
  expect(await readFile(join(old, "disk"), "utf8")).toBe("different");
  expect(fixture.run.mock.calls.filter(([, options]) => options.stage === "lima_create")).toHaveLength(1);
});

test.each(["lost disk", "lost whole VM with verified receipt"])("a completed installation cannot recreate a %s", async kind => {
  vi.stubGlobal("process", {...process, platform:"darwin"});
  await prepareLima(identity, entry);
  await recordVerifiedSandboxHelper(identity, entry);
  await rm(disk());
  if (kind.startsWith("lost whole")) {
    await rm(vm(), {recursive:true});
    await rm(join(fixture.root, "lima-config.json"));
    await writeFile(join(fixture.root, "verified-helper.json"), JSON.stringify({identity, digest:"4".repeat(64)}));
  }
  fixture.run.mockClear(); fixture.tool.mockClear();
  await expect(prepareLima(identity, entry)).rejects.toThrow("lima_sandbox_disk_missing");
  expect(fixture.tool).not.toHaveBeenCalled();
  expect(fixture.run).not.toHaveBeenCalled();
});

test("an unclaimed canonical disk is preserved before preparing tools", async () => {
  await mkdir(vm(), {mode:0o700});
  await writeFile(disk(), "unclaimed", {mode:0o600});
  await expect(prepareLima(identity, entry)).rejects.toThrow("lima_sandbox_disk_exists");
  expect(await readFile(disk(), "utf8")).toBe("unclaimed");
  expect(fixture.tool).not.toHaveBeenCalled();
});

test.each(["Running", "Stopped"])("Prepare resumes a %s first boot with an allocated disk after a Runtime upgrade", async initialState => {
  vi.stubGlobal("process", {...process, platform:"darwin"});
  await writeFile(join(fixture.root, "identity"), identity, {mode:0o600});
  const normal = fixture.run.getMockImplementation()!;
  const newer = Buffer.from("updated Runtime helper");
  let state = "Stopped", attempted = false, provisioned = false;
  fixture.run.mockImplementation(async (command, options) => {
    if (options.stage === "lima_start") {
      await normal(command, options);
      if (!attempted) { attempted = true; state = initialState; throw new Error("interrupted provision"); }
      provisioned = true; state = "Running"; return "";
    }
    if (options.stage === "lima_inspect") return ["abot-sandbox", state, "vz", vm()].join("\n");
    if (options.stage === "lima_stop") { state = "Stopped"; return ""; }
    if (options.stage === "guest_attestation") {
      if (!provisioned) {
        const {HostOperationError} = await import("../command-sandbox/host/operation-diagnostics.js");
        throw new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
      }
      return "1700";
    }
    if (options.stage === "guest_readiness") return "ready";
    return normal(command, options);
  });
  await expect(prepareLima(identity, entry)).rejects.toThrow("interrupted provision");
  const inode = (await lstat(disk())).ino;
  await expect(inspectSandboxHelperUpdate(identity, newer)).resolves.toBe(false);

  vi.resetModules();
  const bootstrap = await import("../command-sandbox/host/bootstrap.js");
  const bundled = vi.spyOn(bootstrap, "packageGuest").mockResolvedValue(newer);
  try {
    const api = await import("../command-sandbox/host/readiness.js");
    await expect(api.getManagedGuestInvocation()).rejects.toThrow("sandbox_guest_unavailable");
    await expect(api.updateSandboxHost()).resolves.toMatchObject({state:"setup_required"});
    expect(fixture.run.mock.calls.some(([, options]) => options.stage === "guest_attestation")).toBe(false);
    await expect(lstat(join(fixture.root, "verified-helper.json"))).rejects.toMatchObject({code:"ENOENT"});
    await expect(api.setupSandboxHost()).resolves.toMatchObject({state:"ready"});
    expect(JSON.parse(await readFile(join(fixture.root, "verified-helper.json"), "utf8")).digest).toBe(bootstrap.sha256(newer));
    await expect(lstat(join(fixture.root, "lima-create.json"))).rejects.toMatchObject({code:"ENOENT"});
    expect((await lstat(disk())).ino).toBe(inode);
    const stages = fixture.run.mock.calls.map(([, options]) => options.stage);
    expect(stages.filter(stage => stage === "lima_create")).toHaveLength(1);
    expect(stages.filter(stage => stage === "lima_stop")).toHaveLength(initialState === "Running" ? 1 : 0);
    const lease = await api.getManagedGuestInvocation();
    await lease.release();
  } finally { bundled.mockRestore(); }
});

test("a successful first start with a failed verification stays in Setup until a complete probe succeeds", async () => {
  vi.stubGlobal("process", {...process, platform:"darwin"});
  await writeFile(join(fixture.root, "identity"), identity, {mode:0o600});
  const normal = fixture.run.getMockImplementation()!;
  let running = false, probeOkay = false;
  fixture.run.mockImplementation(async (command, options) => {
    if (options.stage === "lima_start") { await normal(command, options); running = true; return ""; }
    if (options.stage === "lima_inspect") return ["abot-sandbox", running ? "Running" : "Stopped", "vz", vm()].join("\n");
    if (options.stage === "guest_attestation") return "1700";
    if (options.stage === "guest_readiness") return probeOkay ? "ready" : "failed";
    return normal(command, options);
  });
  vi.resetModules();
  const bootstrap = await import("../command-sandbox/host/bootstrap.js");
  const bundled = vi.spyOn(bootstrap, "packageGuest").mockResolvedValue(entry);
  try {
    const api = await import("../command-sandbox/host/readiness.js");
    await expect(api.setupSandboxHost()).resolves.toMatchObject({state:"setup_required"});
    await expect(lstat(join(fixture.root, "lima-create.json"))).resolves.toBeDefined();
    await expect(api.getManagedGuestInvocation()).rejects.toThrow();
    await expect(lstat(join(fixture.root, "verified-helper.json"))).rejects.toMatchObject({code:"ENOENT"});
    probeOkay = true;
    await expect(api.describeSandboxHost()).resolves.toMatchObject({state:"ready"});
    await expect(lstat(join(fixture.root, "lima-create.json"))).rejects.toMatchObject({code:"ENOENT"});
    expect(fixture.run.mock.calls.filter(([, options]) => options.stage === "lima_start")).toHaveLength(1);
  } finally { bundled.mockRestore(); }
});

test("an unverified disk that disappears or changes identity cannot be replaced or verified", async () => {
  vi.stubGlobal("process", {...process, platform:"darwin"});
  await prepareLima(identity, entry);
  // Keep the old inode live so the filesystem cannot reuse it for a new disk.
  await rename(disk(), join(fixture.root, "old-disk"));
  fixture.run.mockClear();
  await expect(prepareLima(identity, entry)).rejects.toThrow("lima_sandbox_disk_missing");
  await writeFile(disk(), "different disk", {mode:0o600});
  await expect(prepareLima(identity, entry)).rejects.toThrow("lima_config_changed");
  await expect(recordVerifiedSandboxHelper(identity, entry)).rejects.toThrow("lima_config_changed");
  await expect(lstat(join(fixture.root, "verified-helper.json"))).rejects.toMatchObject({code:"ENOENT"});
  expect(fixture.run).not.toHaveBeenCalled();
});

test("an interrupted first start resumes the proven first installation after restart, with a single create", async () => {
  vi.stubGlobal("process", {...process, platform:"darwin"});
  const normal = fixture.run.getMockImplementation()!;
  let interrupt = true;
  fixture.run.mockImplementation(async (call, options) => {
    if (options.stage === "lima_start" && interrupt) { interrupt = false; throw new Error("fixture interrupted"); }
    return normal(call, options);
  });
  await expect(prepareLima(identity, entry)).rejects.toThrow("fixture interrupted");
  await expect(lstat(disk())).rejects.toMatchObject({code:"ENOENT"});
  expect(JSON.parse(await readFile(join(fixture.root, "lima-create.json"), "utf8")).identity).toBe(identity);
  // A newer package must finish this initial setup, not try updating an absent disk.
  const newer = Buffer.from("newer fixture helper");
  await expect(inspectSandboxHelperUpdate(identity, newer)).resolves.toBe(false);
  vi.resetModules();
  const nextProcess = await import("../command-sandbox/host/lima.js");
  await nextProcess.prepareLima(identity, newer);
  await expect(inspectSandboxHelperUpdate(identity, newer)).resolves.toBe(false);
  expect(JSON.parse(await readFile(join(fixture.root, "lima-create.json"), "utf8")).identity).toBe(identity);
  await recordVerifiedSandboxHelper(identity, newer);
  await expect(lstat(join(fixture.root, "lima-create.json"))).rejects.toMatchObject({code:"ENOENT"});
  expect(await readFile(disk(), "utf8")).toBe("same fixture disk");
  expect(fixture.run.mock.calls.filter(([, options]) => options.stage === "lima_create")).toHaveLength(1);
});

test("independent prepare and update callers cannot allocate while a first setup owns the file lock", async () => {
  const normal = fixture.run.getMockImplementation()!;
  let entered!: () => void, release!: () => void;
  const creating = new Promise<void>(done => { entered = done; });
  const resume = new Promise<void>(done => { release = done; });
  fixture.run.mockImplementation(async (call, options) => {
    if (options.stage === "lima_create") { entered(); await resume; }
    return normal(call, options);
  });
  const first = withSandboxSetupLock(fixture.root, () => prepareLima(identity, entry));
  await creating;
  try {
    const preparing = withSandboxSetupLock(fixture.root, () => prepareLima(identity, entry));
    const updating = withSandboxSetupLock(fixture.root, () => updateLimaHelper(identity, Buffer.from("later")));
    await Promise.all([expect(preparing).rejects.toThrow("sandbox_setup_busy"), expect(updating).rejects.toThrow("sandbox_setup_busy")]);
  } finally { release(); await first; }
  expect(await readFile(disk(), "utf8")).toBe("same fixture disk");
  expect(fixture.run.mock.calls.filter(([, options]) => options.stage === "lima_create")).toHaveLength(1);
});
