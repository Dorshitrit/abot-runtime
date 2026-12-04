import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { sha256, updateGuestHelper } from "../command-sandbox/host/bootstrap.js";
import { beginSandboxHelperUpdate, inspectSandboxHelperUpdate, isExistingSandboxInstallation, previousSandboxHelperDigest,
  readPendingHelperUpdate, readSandboxIdentityHint, readVerifiedSandboxDigest, recordVerifiedSandboxHelper,
  prepareExistingWslPolicy, startExistingSandbox, updateSandboxHelper } from "../command-sandbox/host/helper-update.js";
import { hasVerifiedWslPolicy, persistVerifiedHelper, recordVerifiedWslPolicy } from "../command-sandbox/host/helper-state.js";
import { assertPrivateRuntimeAccess } from "../local-host/private-access.js";
import { limaTemplate } from "../command-sandbox/host/lima.js";
import { HostOperationError } from "../command-sandbox/host/operation-diagnostics.js";
import { hostHome, limaHome, limaName, runHost } from "../command-sandbox/host/process.js";
import { wslShell } from "../command-sandbox/host/wsl.js";

vi.mock("../command-sandbox/host/process.js", async original => ({
  ...await original<typeof import("../command-sandbox/host/process.js")>(),
  hostHome: vi.fn(), limaHome: vi.fn(), hostEnvironment: () => ({}), runHost: vi.fn(),
}));
vi.mock("../command-sandbox/host/lima-release.js", () => ({limaTool: async () => "fixture-limactl"}));
vi.mock("../command-sandbox/host/wsl.js", () => ({wslShell: vi.fn(), wslShellFor: (user: string) => ({file: "fixture-wsl", args: [user], env: {}})}));
vi.mock("../local-host/windows-private-access.js", () => ({verifyWindowsPrivateAccess: vi.fn()}));
// Platform variants share a private fixture under the actual test user's home
// permissions. Native ACL behavior has independent platform-specific tests.
vi.mock("../local-host/private-access.js", () => ({assertPrivateRuntimeAccess: vi.fn()}));

const platform = process.platform, nativeGetuid = Object.getOwnPropertyDescriptor(process, "getuid");
const identity = "1".repeat(64), previous = Buffer.from("previous-version"), entry = Buffer.from("current-version");
let home: string;
const stamp = () => join(home, "lima-config.json");
const instance = () => join(home, "lima", limaName);
const config = () => join(instance(), "lima.yaml");
const setPlatform = (value: string) => Object.defineProperty(process, "platform", {value});

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "abot-helper-upgrade-")));
  vi.mocked(hostHome).mockReturnValue(home);
  vi.mocked(limaHome).mockReturnValue(join(home, "lima"));
  await writeFile(join(home, "identity"), identity, {mode: 0o600});
});
afterEach(async () => {
  setPlatform(platform);
  vi.restoreAllMocks();
  if (!nativeGetuid) Reflect.deleteProperty(process, "getuid");
  vi.resetAllMocks();
  await rm(home, {recursive: true, force: true});
});

async function macMachine(state: "Stopped" | "Running") {
  setPlatform("darwin");
  if (!process.getuid) Object.defineProperty(process, "getuid", {configurable: true, value: () => 0});
  await mkdir(instance(), {mode: 0o700, recursive: true});
  const template = limaTemplate(identity, previous, "arm64");
  await writeFile(config(), template, {mode: 0o600});
  await writeFile(stamp(), JSON.stringify({identity, current: sha256(template)}), {mode: 0o600});
  await writeFile(join(instance(), "disk"), "keep disk");
  const fixture = {busy: false, failStart: false, actual: sha256(previous)};
  vi.mocked(runHost).mockImplementation(async (cmd, opts) => {
    expect(cmd.file).toBe("fixture-limactl");
    if (opts?.stage === "lima_inspect") return [limaName, state, "vz", instance()].join("\n");
    if (opts?.stage === "guest_attestation") {
      if (!opts.input!.toString().includes(fixture.actual))
        throw new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
      return "1700";
    }
    if (opts?.stage === "lima_idle") {
      expect(opts.input!.toString()).toContain("TasksCurrent");
      if (fixture.busy) throw new HostOperationError("lima_idle", "host_operation_failed", 1, "ABOT_SANDBOX_COMMAND_ACTIVE");
      return "";
    }
    if (opts?.stage === "lima_stop") { expect(cmd.args).toEqual(["--tty=false", "stop", limaName]); state = "Stopped"; return ""; }
    if (opts?.stage === "lima_start") {
      if (fixture.failStart) throw new Error("fixture start interrupted");
      const script: string = JSON.parse(await readFile(config(), "utf8")).provision[0].script;
      expect(script).not.toContain("apt-get");
      const encoded = script.split("<<'ABOT_GUEST'\n")[1].split("\nABOT_GUEST\n")[0].replaceAll("\n", "");
      fixture.actual = sha256(Buffer.from(encoded, "base64"));
      state = "Running"; return "";
    }
    throw new Error("unexpected host command");
  });
  return fixture;
}

async function wslMachine() {
  const nonce = "a".repeat(32), storage = join(home, "wsl2-" + nonce);
  const receipt = {identity, nonce, image: "b".repeat(64), registration: "{12345678-1234-1234-1234-123456789abc}"};
  await writeFile(join(home, "wsl-installation.json"), JSON.stringify(receipt), {mode: 0o600});
  await mkdir(storage, {mode: 0o700});
  const disk = join(storage, "ext4.vhdx");
  await writeFile(disk, "existing virtual disk");
  return disk;
}

test("passive detection accepts the exact installed Lima template and never opens a guest", async () => {
  await macMachine("Stopped");
  expect(await readSandboxIdentityHint()).toBe(identity);
  expect(await inspectSandboxHelperUpdate(identity, entry)).toBe(true);
  expect(await inspectSandboxHelperUpdate(identity, previous)).toBe(false);
  expect(await previousSandboxHelperDigest(identity)).toBe(sha256(previous));
  await writeFile(config(), limaTemplate(identity, entry, "arm64"));
  await expect(inspectSandboxHelperUpdate(identity, entry)).rejects.toThrow("lima_config_changed");
  await expect(updateSandboxHelper(identity, entry)).rejects.toThrow("lima_config_changed");
  expect(runHost).not.toHaveBeenCalled();
});

test("running VM with a legacy active command cannot be stopped; idle update preserves disk and VM authority", async () => {
  const fixture = await macMachine("Running"), before = JSON.parse(await readFile(config(), "utf8"));
  fixture.busy = true;
  await expect(updateSandboxHelper(identity, entry)).rejects.toThrow("sandbox_commands_active");
  expect(JSON.parse(await readFile(config(), "utf8"))).toEqual(before);
  expect(vi.mocked(runHost).mock.calls.some(([, opts]) => opts?.stage === "lima_stop")).toBe(false);
  fixture.busy = false;
  await updateSandboxHelper(identity, entry);
  const after = JSON.parse(await readFile(config(), "utf8"));
  expect({...after, provision: before.provision}).toEqual(before);
  expect(after.provision[0].script).not.toMatch(/apt-get|systemctl|useradd|https?:/u);
  expect(after.provision[0].script).toContain(sha256(previous));
  expect(await readFile(join(instance(), "disk"), "utf8")).toBe("keep disk");
  expect(await inspectSandboxHelperUpdate(identity, entry)).toBe(true);
  await recordVerifiedSandboxHelper(identity, entry);
  expect(await inspectSandboxHelperUpdate(identity, entry)).toBe(false);
  expect(await previousSandboxHelperDigest(identity)).toBe(sha256(entry));
});

test("stopped owned guest retries the existing disk after the template changed but start failed", async () => {
  const fixture = await macMachine("Stopped");
  fixture.failStart = true;
  await expect(updateSandboxHelper(identity, entry)).rejects.toThrow("fixture start interrupted");
  expect(await inspectSandboxHelperUpdate(identity, entry)).toBe(true);
  fixture.failStart = false;
  const saved = await readFile(config());
  await updateSandboxHelper(identity, entry);
  expect(await readFile(config())).toEqual(saved);
  expect(vi.mocked(runHost).mock.calls.some(([, opts]) => opts?.stage === "lima_stop" || opts?.stage === "lima_create")).toBe(false);
});

test.each(["linux", "win32"])("%s upgrade checks the existing identity and exact former helper before any root operation", async system => {
  setPlatform(system);
  if (system === "win32") await wslMachine();
  if (system === "linux") {
    if (!process.getuid) Object.defineProperty(process, "getuid", {configurable: true, value: () => 1000});
    else vi.spyOn(process, "getuid").mockReturnValue(1000);
  }
  expect(await inspectSandboxHelperUpdate(identity, entry)).toBe(false);
  expect(await previousSandboxHelperDigest(identity)).toBe("27a2027915bb6f0c19e9b902818fd915ec5e2ca4a430356e937dda4af0857299");
  await recordVerifiedSandboxHelper(identity, previous);
  expect(await inspectSandboxHelperUpdate(identity, entry)).toBe(true);
  expect(runHost).not.toHaveBeenCalled();
  vi.mocked(wslShell).mockResolvedValue({file: "fixture-wsl", args: ["abot"], env: {}});
  const mismatch = new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
  vi.mocked(runHost).mockRejectedValue(mismatch);
  await expect(updateSandboxHelper(identity, entry)).rejects.toBe(mismatch);
  expect(vi.mocked(runHost).mock.calls.every(([,opts]) => opts?.stage === "guest_attestation")).toBe(true);
  vi.mocked(runHost).mockReset().mockRejectedValueOnce(mismatch).mockResolvedValueOnce("1000").mockResolvedValueOnce("");
  await updateSandboxHelper(identity, entry);
  const calls = vi.mocked(runHost).mock.calls;
  expect(calls[1][1]!.input!.toString()).toContain(sha256(previous));
  expect(calls[2][0]).toMatchObject(system === "linux" ? {file: "/usr/bin/pkexec"} : {file: "fixture-wsl", args: ["root", "/bin/sh", "-s"]});
  expect(calls[2][1]!.input!.toString()).not.toMatch(/apt-get|curl|useradd|wsl --import/u);
  expect(await inspectSandboxHelperUpdate(identity, entry)).toBe(true);
  vi.mocked(runHost).mockReset().mockResolvedValueOnce("1000");
  await updateSandboxHelper(identity, entry);
  expect(runHost).toHaveBeenCalledTimes(1);
  expect(vi.mocked(runHost).mock.calls[0][1]).toMatchObject({stage: "guest_attestation"});
});

test("update gate survives interruption, retargeting and a failed old verification; corruption stays closed", async () => {
  setPlatform("linux");
  const newer = Buffer.from("next build");
  await recordVerifiedSandboxHelper(identity, previous);
  await beginSandboxHelperUpdate(identity, entry);
  expect(await readPendingHelperUpdate(identity)).toMatchObject({target: sha256(entry)});
  expect(await readVerifiedSandboxDigest(identity, true)).toBe(sha256(previous));
  await beginSandboxHelperUpdate(identity, newer);
  await expect(recordVerifiedSandboxHelper(identity, entry)).rejects.toThrow("sandbox_helper_update_required");
  expect(await inspectSandboxHelperUpdate(identity, newer)).toBe(true);
  expect(await readPendingHelperUpdate(identity)).toMatchObject({target: sha256(newer)});
  await recordVerifiedSandboxHelper(identity, newer);
  expect(await readPendingHelperUpdate(identity)).toBeUndefined();
  expect(await readVerifiedSandboxDigest(identity, false)).toBe(sha256(newer));
  await writeFile(join(home, "verified-helper.json"), JSON.stringify({identity, digest: sha256(entry), pending: {target: "broken"}}));
  await expect(readPendingHelperUpdate(identity)).rejects.toThrow("host_storage_untrusted");
  await expect(beginSandboxHelperUpdate(identity, newer)).rejects.toThrow("host_storage_untrusted");
  expect(runHost).not.toHaveBeenCalled();
});

test("WSL finds the actual intermediate build after update interrupted before full verification", async () => {
  setPlatform("win32");
  await wslMachine();
  await recordVerifiedSandboxHelper(identity, previous);
  const newer = Buffer.from("newest"), mismatch = new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
  vi.mocked(wslShell).mockResolvedValue({file: "fixture-wsl", args: ["abot"], env: {}});
  vi.mocked(runHost).mockRejectedValueOnce(mismatch).mockResolvedValueOnce("1000").mockResolvedValueOnce("");
  await updateSandboxHelper(identity, entry);
  await beginSandboxHelperUpdate(identity, newer);
  expect(await readPendingHelperUpdate(identity)).toEqual({target: sha256(newer), replacing: {from: sha256(previous), to: sha256(entry)}});
  vi.mocked(runHost).mockReset().mockRejectedValueOnce(mismatch).mockResolvedValueOnce("1000").mockResolvedValueOnce("");
  await updateSandboxHelper(identity, newer);
  expect(vi.mocked(runHost).mock.calls[1][1]!.input!.toString()).toContain(sha256(entry));
  expect(await readPendingHelperUpdate(identity)).toEqual({target: sha256(newer), replacing: {from: sha256(entry), to: sha256(newer)}});
  await recordVerifiedSandboxHelper(identity, newer);
  expect(await readPendingHelperUpdate(identity)).toBeUndefined();
});

test("Lima wake verifies a physical disk and never boots a fresh or old installing template", async () => {
  await macMachine("Stopped");
  expect(await isExistingSandboxInstallation(identity, true)).toBe(true);
  await startExistingSandbox(identity);
  expect(vi.mocked(runHost).mock.calls.filter(([,opts]) => opts?.stage === "lima_start")).toHaveLength(1);
  await rm(join(instance(), "disk"));
  await writeFile(join(instance(), "diffdisk"), "unrelated file");
  vi.mocked(runHost).mockClear();
  await expect(startExistingSandbox(identity)).rejects.toThrow();
  await expect(updateSandboxHelper(identity, entry)).rejects.toThrow();
  expect(runHost).not.toHaveBeenCalled();
});

test("a new build can finish a prior stopped Mac update before staging its own helper", async () => {
  const vm = await macMachine("Stopped");
  vm.failStart = true;
  await expect(updateSandboxHelper(identity, entry)).rejects.toThrow("fixture start interrupted");
  vm.failStart = false;
  const newer = Buffer.from("next version");
  await updateSandboxHelper(identity, newer);
  expect(vm.actual).toBe(sha256(newer));
  expect(await readPendingHelperUpdate(identity)).toMatchObject({target: sha256(newer)});
  await recordVerifiedSandboxHelper(identity, newer);
  expect(await inspectSandboxHelperUpdate(identity, newer)).toBe(false);
});

test("interrupted same-version wake never boots the old installation template", async () => {
  const vm = await macMachine("Stopped");
  await writeFile(stamp(), JSON.stringify({identity, current: sha256(await readFile(config())), next: "f".repeat(64),
    helperUpdate: {previous: sha256(previous), target: sha256(previous)}}));
  await updateSandboxHelper(identity, entry);
  expect(vm.actual).toBe(sha256(entry));
  expect(vi.mocked(runHost).mock.calls.filter(([, opts]) => opts?.stage === "lima_start")).toHaveLength(1);
});

test("WSL wake requires both a completed claim and its existing virtual disk", async () => {
  setPlatform("win32");
  expect(await isExistingSandboxInstallation(identity, true)).toBe(false);
  await expect(startExistingSandbox(identity)).rejects.toThrow();
  const disk = await wslMachine();
  expect(await isExistingSandboxInstallation(identity, true)).toBe(true);
  expect(wslShell).not.toHaveBeenCalled();
  await startExistingSandbox(identity);
  expect(wslShell).toHaveBeenCalledOnce();
  await rm(disk);
  expect(await isExistingSandboxInstallation(identity, true)).toBe(false);
  await expect(startExistingSandbox(identity)).rejects.toThrow();
  await expect(updateSandboxHelper(identity, entry)).rejects.toThrow();
  expect(wslShell).toHaveBeenCalledOnce();
});

test("maintenance validates privileged script inputs and preserves all files until installed bytes are verified", () => {
  expect(() => updateGuestHelper(identity, "invalid", entry, "wsl")).toThrow();
  expect(() => updateGuestHelper(identity, sha256(previous), entry, -1)).toThrow();
  const script = updateGuestHelper(identity, sha256(previous), entry, "wsl");
  expect(script.indexOf('actual=$(sha256sum')).toBeLessThan(script.indexOf("mktemp"));
  expect(script.indexOf("sha256sum -c -", script.indexOf("ABOT_GUEST"))).toBeLessThan(script.indexOf("mv -fT"));
  expect(script).toContain("/etc/wsl.conf");
});

test("full Windows verification upgrades a same-digest receipt and only active reads verify ACLs", async () => {
  setPlatform("win32");
  const path = join(home, "verified-helper.json"), digest = sha256(entry);
  await writeFile(path, JSON.stringify({identity, digest}), {mode: 0o600});
  expect(await hasVerifiedWslPolicy(identity, true)).toBe(false);
  await persistVerifiedHelper(identity, digest);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({identity, digest, wslBinfmtPolicy: 1});
  vi.mocked(assertPrivateRuntimeAccess).mockClear();
  expect(await hasVerifiedWslPolicy(identity, true)).toBe(true);
  expect(assertPrivateRuntimeAccess).not.toHaveBeenCalled();
  expect(await hasVerifiedWslPolicy(identity)).toBe(true);
  expect(vi.mocked(assertPrivateRuntimeAccess).mock.calls.map(([file]) => file)).toEqual([home, path]);
  vi.mocked(assertPrivateRuntimeAccess).mockRejectedValueOnce(new Error("host_storage_untrusted"));
  await expect(hasVerifiedWslPolicy(identity)).rejects.toThrow("host_storage_untrusted");
  await writeFile(path, JSON.stringify({identity, digest, wslBinfmtPolicy: "1"}));
  await expect(hasVerifiedWslPolicy(identity, true)).rejects.toThrow("host_storage_untrusted");
  await expect(recordVerifiedWslPolicy(identity)).rejects.toThrow("host_storage_untrusted");
});

test("explicit policy verification preserves pending replacements and supports receipt-less installations", async () => {
  setPlatform("win32");
  const path = join(home, "verified-helper.json");
  expect(await hasVerifiedWslPolicy(identity)).toBe(false);
  await recordVerifiedWslPolicy(identity);
  expect(await hasVerifiedWslPolicy(identity)).toBe(true);
  expect(await readVerifiedSandboxDigest(identity, false)).toBeUndefined();
  expect(await readPendingHelperUpdate(identity)).toBeUndefined();
  const digest = sha256(previous), target = sha256(entry);
  const legacy = {identity, digest, pending: {target, replacing: {from: digest, to: target}}};
  await writeFile(path, JSON.stringify(legacy));
  await recordVerifiedWslPolicy(identity);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({...legacy, wslBinfmtPolicy: 1});
  await expect(hasVerifiedWslPolicy("0".repeat(64))).rejects.toThrow("host_storage_untrusted");
  await expect(persistVerifiedHelper(identity, digest)).rejects.toThrow("sandbox_helper_update_required");
});

test.each(["linux", "darwin"])("verified helper receipts on %s keep their existing format", async system => {
  setPlatform(system);
  const digest = sha256(entry);
  await persistVerifiedHelper(identity, digest);
  expect(JSON.parse(await readFile(join(home, "verified-helper.json"), "utf8"))).toEqual({identity, digest});
  expect(await hasVerifiedWslPolicy(identity)).toBe(false);
  await expect(recordVerifiedWslPolicy(identity)).rejects.toThrow("sandbox_guest_platform_unsupported");
});

test("explicit WSL Prepare authenticates a stale helper and repairs just its policy, preserving its update receipt", async () => {
  setPlatform("win32");
  await wslMachine();
  await recordVerifiedSandboxHelper(identity, previous);
  await beginSandboxHelperUpdate(identity, entry);
  const before = await readFile(join(home, "verified-helper.json"));
  vi.mocked(wslShell).mockResolvedValue({file: "fixture-wsl", args: ["abot"], env: {}});
  const mismatch = new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
  const policy = new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_BINFMT");
  vi.mocked(runHost).mockResolvedValueOnce("installed").mockRejectedValueOnce(mismatch).mockRejectedValueOnce(policy)
    .mockResolvedValueOnce("").mockResolvedValueOnce("1000");
  await expect(prepareExistingWslPolicy(identity, entry)).resolves.toBe("previous");
  const calls = vi.mocked(runHost).mock.calls;
  expect(calls.map(([cmd]) => cmd.args[0])).toEqual(["nobody", "abot", "abot", "root", "abot"]);
  const legacy = calls[2][1]!.input!.toString();
  expect(legacy.indexOf("check=BINFMT")).toBeGreaterThan(legacy.indexOf("check=HELPER"));
  const install = calls[3][1]!.input!.toString();
  expect(install).toContain(sha256(previous));
  expect(install).toContain('test "$abot_account_present" = 1');
  expect(install).not.toMatch(/apt-get|useradd|ABOT_GUEST|enable-linger/);
  const recheck = calls[4][1]!.input!.toString();
  expect(recheck.indexOf("check=BINFMT")).toBeLessThan(recheck.indexOf("check=SCRATCH"));
  expect(await readFile(join(home, "verified-helper.json"))).toEqual(before);
});

test("explicit WSL Prepare returns incomplete, accepts a verified current helper, and refuses unknown helpers before root", async () => {
  setPlatform("win32");
  await wslMachine();
  vi.mocked(wslShell).mockResolvedValue({file: "fixture-wsl", args: ["abot"], env: {}});
  const host = vi.mocked(runHost);
  host.mockResolvedValueOnce("incomplete");
  await expect(prepareExistingWslPolicy(identity, entry)).resolves.toBe("incomplete");
  expect(host).toHaveBeenCalledTimes(1);
  host.mockResolvedValueOnce("installed").mockResolvedValueOnce("1000");
  await expect(prepareExistingWslPolicy(identity, entry)).resolves.toBe("current");
  const mismatch = new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
  host.mockResolvedValueOnce("installed").mockRejectedValue(mismatch);
  await expect(prepareExistingWslPolicy(identity, entry)).rejects.toBe(mismatch);
  expect(host.mock.calls.some(([cmd]) => cmd.args[0] === "root")).toBe(false);
});

test("only explicit Prepare normalizes a recognized legacy identity and reinspects it before checking the helper", async () => {
  setPlatform("win32");
  await wslMachine();
  await recordVerifiedSandboxHelper(identity, entry);
  vi.mocked(wslShell).mockResolvedValue({file: "fixture-wsl", args: ["abot"], env: {}});
  const rejected = new HostOperationError("wsl_identity", "host_operation_failed", 1);
  const host = vi.mocked(runHost);
  host.mockRejectedValueOnce(rejected).mockResolvedValueOnce("protected");
  await expect(prepareExistingWslPolicy(identity, entry)).rejects.toBe(rejected);
  expect(host.mock.calls.every(([cmd]) => cmd.args[0] === "nobody")).toBe(true);
  host.mockReset().mockRejectedValueOnce(rejected).mockResolvedValueOnce("legacy").mockResolvedValueOnce("")
    .mockResolvedValueOnce("installed").mockResolvedValueOnce("1000");
  await expect(prepareExistingWslPolicy(identity, entry)).resolves.toBe("current");
  expect(host.mock.calls.map(([cmd]) => cmd.args[0])).toEqual(["nobody", "nobody", "root", "nobody", "abot"]);
  const detection = host.mock.calls[1][1]!.input!.toString();
  expect(detection).toContain("else\n exit 1\nfi\necho legacy");
  const replacement = host.mock.calls[2][1]!.input!.toString();
  expect(replacement).not.toMatch(/apt-get|useradd|ABOT_GUEST|daemon-reload/);
  expect(host.mock.calls[0][1]!.input).toEqual(host.mock.calls[3][1]!.input);
  host.mockReset().mockRejectedValueOnce(rejected).mockResolvedValueOnce("legacy").mockResolvedValueOnce("")
    .mockRejectedValueOnce(rejected);
  await expect(prepareExistingWslPolicy(identity, entry)).rejects.toBe(rejected);
  expect(host.mock.calls.every(([cmd]) => cmd.args[0] !== "abot")).toBe(true);
});
