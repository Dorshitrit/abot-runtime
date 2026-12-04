import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { attestation, bootstrapGuest, inspectExistingWslHelper, sha256, wslConfiguration } from "../command-sandbox/host/bootstrap.js";
import { wslAccountPreflight } from "../command-sandbox/host/wsl-account.js";
import { installWslBinfmtPolicy, verifyActiveWslBinfmtPolicy, verifyWslBinfmtPolicy } from "../command-sandbox/host/wsl-binfmt.js";
import { guestMountPolicy } from "../command-sandbox/host/guest-mounts.js";
import { prepareLimaConfig } from "../command-sandbox/host/lima-installation.js";
import { limaTemplate } from "../command-sandbox/host/lima.js";
import { recoverSetupStage, withSetupStage } from "../command-sandbox/host/setup-stage.js";
import { withSandboxSetupLock } from "../command-sandbox/host/setup-lock.js";
import { ensureImportedWsl, installedWsl } from "../command-sandbox/host/wsl-installation.js";
import { registryOwnership } from "../command-sandbox/host/wsl.js";
import { linuxSandboxArgs, linuxSystemRoots } from "../command-sandbox/linux/plan.js";

const identity = "1".repeat(64), image = "2".repeat(64);
const guid = "{12345678-1234-1234-1234-123456789abc}";
const roots: string[] = [];
async function directory() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "abot-sandbox-setup-test-")));
  roots.push(path);
  return path;
}
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

test("the filesystem lock serializes independent setup callers and releases after failure", async () => {
  const root = await directory();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const first = withSandboxSetupLock(root, async () => { entered(); await hold; });
  await started;
  const conflicting = vi.fn();
  try { await expect(withSandboxSetupLock(root, conflicting)).rejects.toThrow("sandbox_setup_busy"); }
  finally { release(); await first; }
  expect(conflicting).not.toHaveBeenCalled();
  await expect(withSandboxSetupLock(root, async () => { throw new Error("interrupted"); })).rejects.toThrow("interrupted");
  await expect(withSandboxSetupLock(root, async () => "retry")).resolves.toBe("retry");
});

test("an interrupted image download only releases its recorded private staging directory", async () => {
  const root = await directory(), token = "a".repeat(32);
  const project = join(root, "project"); await mkdir(project); await writeFile(join(project, "source"), "keep");
  const receipt = join(root, "wsl-image-staging.json");
  await writeFile(receipt, JSON.stringify({ identity, token: "../project" }));
  await expect(recoverSetupStage(root, "wsl-image", identity)).rejects.toThrow("host_storage_untrusted");
  const interrupted = join(root, ".wsl-image-" + token); await mkdir(interrupted, { mode: 0o700 });
  await writeFile(join(interrupted, "partial.wsl"), "fixture");
  await writeFile(receipt, JSON.stringify({ identity, token }));
  await expect(withSetupStage(root, "wsl-image", identity, async stage => {
    await expect(readFile(join(interrupted, "partial.wsl"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(stage, "archive"), "fixture");
    return 1;
  })).resolves.toBe(1);
  await expect(readFile(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(project, "source"), "utf8")).toBe("keep");
});

test("WSL resumes a completed import after interruption and status cannot adopt a pending guest", async () => {
  const root = await directory(); let registered = false, calls = 0;
  const ops = {
    registration: async () => registered ? guid : undefined,
    import: async (path: string) => {
      calls++; await mkdir(path, { mode: 0o700 }); await writeFile(join(path, "ext4.vhdx"), "registered");
      registered = true; throw new Error("interrupted");
    },
    verifyIdentity: vi.fn(async () => {}),
  };
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("interrupted");
  await expect(installedWsl(root, identity)).rejects.toThrow("wsl_guest_missing");
  const orphan = join(root, "wsl2-" + "b".repeat(32));
  await mkdir(orphan, {mode: 0o700}); await writeFile(join(orphan, "ext4.vhdx"), "preserve");
  await ensureImportedWsl(root, identity, image, ops);
  const receipt = await installedWsl(root, identity);
  expect(receipt).toEqual({ path: expect.stringMatching(/wsl2-[0-9a-f]{32}$/), id: guid });
  expect(calls).toBe(1);
  expect(ops.verifyIdentity).toHaveBeenCalledOnce();
  await ensureImportedWsl(root, identity, image, ops);
  expect(await readFile(join(orphan, "ext4.vhdx"), "utf8")).toBe("preserve");
  await expect(ensureImportedWsl(root, identity, image, { ...ops, registration: async () => undefined })).rejects.toThrow("wsl_sandbox_disk_exists");
  await rm(join(receipt.path, "ext4.vhdx"));
  await expect(installedWsl(root, identity)).rejects.toMatchObject({code: "ENOENT"});
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toMatchObject({code: "ENOENT"});
  expect(calls).toBe(1);
});

test("an unregistered VHD blocks every retry before download/import, including after a process restart", async () => {
  const root = await directory();
  const ops = {
    registration: async () => undefined,
    import: vi.fn(async (path: string) => {
      await mkdir(path, {mode: 0o700}); await writeFile(join(path, "ext4.vhdx"), "preserve");
      throw new Error("interrupted");
    }),
    verifyIdentity: vi.fn(),
  };
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("interrupted");
  const stamp = await readFile(join(root, "wsl-installation.json"));
  const inventory = await readdir(root);
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("wsl_sandbox_disk_exists");
  vi.resetModules();
  const restarted = await import("../command-sandbox/host/wsl-installation.js");
  await expect(restarted.ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("wsl_sandbox_disk_exists");
  expect(ops.import).toHaveBeenCalledOnce();
  expect(ops.verifyIdentity).not.toHaveBeenCalled();
  const target = ops.import.mock.calls[0][0];
  expect(await readFile(join(target, "ext4.vhdx"), "utf8")).toBe("preserve");
  expect(await readFile(join(root, "wsl-installation.json"))).toEqual(stamp);
  expect(await readdir(root)).toEqual(inventory);
});

test("WSL retries an interrupted empty target at its original path and keeps unrelated storage untouched", async () => {
  const root = await directory(), other = join(root, "unrelated");
  await mkdir(other); await writeFile(join(other, "ext4.vhdx"), "elsewhere");
  let registered = false, incomplete = true;
  const ops = {
    registration: async () => registered ? guid : undefined,
    import: vi.fn(async (path: string) => {
      if (incomplete) {
        await mkdir(path, {mode: 0o700}); incomplete = false; throw new Error("interrupted");
      }
      await writeFile(join(path, "ext4.vhdx"), "registered"); registered = true;
    }), verifyIdentity: vi.fn(),
  };
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("interrupted");
  await ensureImportedWsl(root, identity, image, ops);
  expect(ops.import).toHaveBeenCalledTimes(2);
  expect(ops.import.mock.calls[1][0]).toBe(ops.import.mock.calls[0][0]);
  expect((await installedWsl(root, identity)).path).toBe(ops.import.mock.calls[0][0]);
  expect(await readFile(join(other, "ext4.vhdx"), "utf8")).toBe("elsewhere");
});

test.each(["wsl2", "wsl2-" + "c".repeat(32)])("leftover managed disk at %s blocks new allocation with or without a stale claim", async name => {
  const root = await directory(), orphan = join(root, name);
  await mkdir(orphan, {mode: 0o700}); await writeFile(join(orphan, "ext4.vhdx"), "old data");
  const ops = {registration: async () => undefined, import: vi.fn(), verifyIdentity: vi.fn()};
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("wsl_sandbox_disk_exists");
  expect(await readdir(root)).toEqual([name]);
  const nonce = "d".repeat(32);
  await writeFile(join(root, "wsl-installation.json"), JSON.stringify({identity, nonce, image}), {mode: 0o600});
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("wsl_sandbox_disk_exists");
  expect(ops.import).not.toHaveBeenCalled();
  expect(await readFile(join(orphan, "ext4.vhdx"), "utf8")).toBe("old data");
});

test("an ambiguous managed directory cannot redirect an import to unrelated storage", async () => {
  const root = await directory(), outside = await directory();
  await symlink(outside, join(root, "wsl2-" + "a".repeat(32)), "junction");
  const ops = {registration: async () => undefined, import: vi.fn(), verifyIdentity: vi.fn()};
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("wsl_name_conflict");
  expect(await readdir(outside)).toEqual([]);
  expect(ops.import).not.toHaveBeenCalled();
});

test("a matching legacy registration reuses its original physical disk even with an old rotated directory", async () => {
  const root = await directory(), path = join(root, "wsl2"), leftover = join(root, "wsl2-" + "e".repeat(32));
  await writeFile(join(root, "wsl-id"), guid, {mode: 0o600});
  for (const dir of [path, leftover]) {
    await mkdir(dir, {mode: 0o700}); await writeFile(join(dir, "ext4.vhdx"), "keep");
  }
  const ops = {registration: vi.fn(async () => guid), import: vi.fn(), verifyIdentity: vi.fn()};
  await ensureImportedWsl(root, identity, image, ops);
  expect(await installedWsl(root, identity)).toEqual({id: guid, path});
  expect(ops.registration).toHaveBeenCalledExactlyOnceWith(path);
  expect(ops.import).not.toHaveBeenCalled();
});

test("WSL rejects unrelated registrations, mismatched image identity and unverifiable rootfs contents", async () => {
  const root = await directory();
  let registration: string | undefined = guid;
  const ops = { registration: async () => registration, import: vi.fn(async (p: string) => {
    await mkdir(p, { mode: 0o700 }); await writeFile(join(p, "ext4.vhdx"), "fixture"); registration = guid;
  }), verifyIdentity: vi.fn(async () => { throw new Error("guest_identity_invalid"); }) };
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("wsl_name_conflict");
  expect(ops.import).not.toHaveBeenCalled();
  registration = undefined;
  await expect(ensureImportedWsl(root, identity, image, ops)).rejects.toThrow("guest_identity_invalid");
  await expect(installedWsl(root, identity)).rejects.toThrow("wsl_guest_missing");
  await expect(ensureImportedWsl(root, identity, "3".repeat(64), ops)).rejects.toThrow("wsl_name_conflict");
  expect(ops.verifyIdentity).toHaveBeenCalledOnce();
  expect(registryOwnership([guid, "2", "C:\\owned"].join("\n"), "C:\\owned")).toBe(guid);
  for (const raw of [[guid, "1", "C:\\owned"], [guid, "2", "C:\\foreign"], ["invalid", "2", "C:\\owned"]])
    expect(() => registryOwnership(raw.join("\n"), "C:\\owned")).toThrow("wsl_name_conflict");
});

test("Lima recovers an interrupted first create, pins the whole document and never stops a running instance", async () => {
  const root = await directory(), instance = join(root, "vm"), config = join(instance, "lima.yaml");
  let state = "Stopped";
  const ops = {
    template: (nonce: string) => "expected " + nonce,
    create: vi.fn(async (template: string) => {
      await mkdir(instance); await writeFile(config, "generated: " + template); throw new Error("interrupted");
    }),
    state: async () => state,
  };
  await expect(prepareLimaConfig(root, instance, identity, ops)).rejects.toThrow("interrupted");
  state = "Running";
  await expect(prepareLimaConfig(root, instance, identity, ops)).rejects.toThrow("lima_config_changed");
  expect(await readFile(config, "utf8")).toMatch(/^generated:/);
  state = "Stopped";
  await prepareLimaConfig(root, instance, identity, ops);
  expect(ops.create).toHaveBeenCalledOnce();
  const installed = await readFile(config, "utf8");
  expect(installed).toMatch(/^expected [a-f0-9]{32}$/);
  state = "Running";
  await expect(prepareLimaConfig(root, instance, identity, ops)).rejects.toThrow("lima_running_needs_repair");
  expect(await readFile(config, "utf8")).toBe(installed);
});

test("an unowned Lima directory is preserved; the managed template pins the Ubuntu image and excludes host mounts", async () => {
  const root = await directory(), instance = join(root, "vm");
  await mkdir(instance); await writeFile(join(instance, "project"), "fixture");
  const create = vi.fn();
  await expect(prepareLimaConfig(root, instance, identity, { template: () => "", create, state: async () => "Stopped" }))
    .rejects.toThrow("lima_config_changed");
  expect(create).not.toHaveBeenCalled();
  expect(await readFile(join(instance, "project"), "utf8")).toBe("fixture");
  const config = JSON.parse(limaTemplate(identity, Buffer.from("fixture"), "arm64"));
  expect(config).toMatchObject({ vmType: "vz", mounts: [], copyToHost: [], ssh: { forwardAgent: false } });
  expect(config.images[0].location).toMatch(/^https:\/\/cloud-images\.ubuntu\.com\/releases\/resolute\/release-[0-9]{8}\//);
  expect(config.images[0].digest).toMatch(/^sha256:[0-9a-f]{64}$/);
});

test.skipIf(process.platform === "win32")("production mount filter accepts read-only WSL drivers only outside the command's filesystem", () => {
  // Only the pure awk filter is evaluated, with synthetic mountinfo supplied on stdin.
  function allowed(records: string[], wsl = true) {
    const source = guestMountPolicy(wsl).split(" '\n")[1].split("' /proc/self/mountinfo")[0];
    try { execFileSync("/usr/bin/awk", ["-v", "wsl=" + Number(wsl), source], { input: records.join("\n") + "\n", stdio: ["pipe", "pipe", "pipe"] }); return true; }
    catch { return false; }
  }
  const drivers = "160 64 0:38 / /usr/lib/wsl/drivers ro,nosuid,nodev - 9p drivers ro,aname=drivers;fmask=222,access=client";
  const wslg = "162 64 0:40 / /mnt/wslg rw,nosuid - tmpfs none rw";
  expect(allowed([drivers, wslg])).toBe(true);
  expect(allowed([drivers], false)).toBe(false);
  for (const record of [drivers.replace("ro,nosuid", "rw,nosuid"), drivers.replace("9p drivers", "9p C:"),
    drivers.replace("aname=drivers", "aname=drvfs;path=C:"), drivers.replace("/usr/lib/wsl/drivers", "/mnt/c"),
    drivers.replace("/usr/lib/wsl/drivers", "/usr/bin/driver"), drivers.replace("9p drivers", "virtiofs drivers"), "bad"])
    expect(allowed([record])).toBe(false);
  const roots = linuxSystemRoots("x64");
  const args = linuxSandboxArgs({ directory: "/fixture", relativeCwd: ".", command: "example", timeoutMs: 100 },
    "x64", "/scratch", [...roots.required, ...roots.optional]);
  for (const path of ["/mnt", "/run", "/init", "/usr/lib/wsl", "/dev/dxg", "/tmp/.X11-unix", "/run/WSL"]) expect(args).not.toContain(path);
  expect(args).toContain("--clearenv");
  expect(wslConfiguration).toContain("[interop]\nenabled=false\nappendWindowsPath=false");
  for (const script of [attestation(identity, image, undefined, true), bootstrapGuest(identity, Buffer.from("fixture"), "wsl")]) {
    expect(script).toContain(guestMountPolicy(true));
    expect(script).toContain(sha256(wslConfiguration));
  }
});

test("only WSL installs its binfmt policy before package work and attests it before trusting the helper", () => {
  const entry = Buffer.from("fixture");
  const setup = bootstrapGuest(identity, entry, "wsl");
  const verifiedIdentity = setup.indexOf(sha256(wslConfiguration));
  const policy = setup.indexOf(installWslBinfmtPolicy);
  expect(verifiedIdentity).toBeGreaterThan(0);
  const accountCheck = setup.indexOf(wslAccountPreflight(identity));
  expect(accountCheck).toBeGreaterThan(verifiedIdentity);
  expect(policy).toBeGreaterThan(accountCheck);
  expect(policy).toBeLessThan(setup.indexOf("apt-get update"));
  expect(setup.lastIndexOf(verifyActiveWslBinfmtPolicy)).toBeGreaterThan(setup.indexOf("apt-get install"));
  const check = attestation(identity, image, undefined, true);
  const policyCheck = check.indexOf("check=BINFMT\n" + verifyWslBinfmtPolicy);
  expect(policyCheck).toBeGreaterThan(check.indexOf(sha256(wslConfiguration)));
  expect(policyCheck).toBeLessThan(check.indexOf("check=SCRATCH"));
  for (const kind of ["lima", 1000] as const) {
    expect(bootstrapGuest(identity, entry, kind)).not.toContain(installWslBinfmtPolicy);
    expect(attestation(identity, image, kind === "lima" ? undefined : kind)).not.toContain(verifyWslBinfmtPolicy);
  }
});

test.skipIf(process.platform !== "linux")("only an intact import marker with an absent helper identifies an interrupted first setup", async () => {
  const root = await directory(), marker = join(root, "etc/abot-sandbox-installation");
  const helperDir = join(root, "usr/local/lib/abot-sandbox"), helper = join(helperDir, "guest.cjs");
  await mkdir(join(root, "etc"));
  await mkdir(join(root, "usr/local/lib"), {recursive: true});
  await writeFile(join(root, "etc/wsl.conf"), wslConfiguration);
  await writeFile(marker, identity + "\n", {mode: 0o644});
  const script = inspectExistingWslHelper(identity).replace(guestMountPolicy(true), "true")
    .replace(/(?<=\s)\/(?=\s|(?:etc|usr)(?:\/|\s))/gu, root + "/");
  const run = () => spawnSync("/bin/sh", ["-s"], {encoding: "utf8",
    input: 'stat() { case "$2" in %u) echo 0;; %u:%g:%h) echo "0:0:$(command stat -c %h "$3")";; *) command stat "$@";; esac; }\n' + script});
  expect(run()).toMatchObject({status: 0, stdout: "incomplete\n"});
  await chmod(marker, 0o444);
  expect(run().status).not.toBe(0);
  await chmod(marker, 0o644);
  await mkdir(helperDir);
  await symlink("missing", helper);
  expect(run().status).not.toBe(0);
  await rm(helper);
  await writeFile(helper, "fixture");
  expect(run()).toMatchObject({status: 0, stdout: "installed\n"});
  await writeFile(join(root, "etc/wsl.conf"), "different configuration");
  expect(run().status).not.toBe(0);
});
