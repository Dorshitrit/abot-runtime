import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { assertHostDirectory } from "../command-sandbox/host/ownership.js";
import * as hostProcess from "../command-sandbox/host/process.js";
import { prepareWslImportStorage } from "../command-sandbox/host/wsl-storage.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-wsl-storage-")));
  roots.push(root);
  const home = join(root, "private"), target = join(home, "wsl2-" + "1".repeat(32));
  await assertHostDirectory(home, true);
  return { root, home, target };
}
function mockAclGrant() {
  vi.spyOn(hostProcess, "systemTool").mockReturnValue("C:\\Windows\\System32\\icacls.exe");
  vi.spyOn(hostProcess, "hostEnvironment").mockReturnValue({ SystemRoot: "C:\\Windows" });
  return vi.spyOn(hostProcess, "runHost").mockResolvedValue("");
}

test("fresh and already-created empty WSL targets receive only the LocalSystem inheritable grant", async () => {
  const { home, target } = await fixture();
  const grant = mockAclGrant();
  const archive = join(home, "private-archive"); await writeFile(archive, "unchanged");
  await prepareWslImportStorage(home, target);
  await prepareWslImportStorage(home, target);
  expect(grant).toHaveBeenCalledTimes(2);
  expect(grant).toHaveBeenCalledWith({ file: "C:\\Windows\\System32\\icacls.exe", env: { SystemRoot: "C:\\Windows" },
    args: [target, "/grant", "*S-1-5-18:(OI)(CI)F"] }, { timeout: 10_000, stage: "wsl_storage_access" });
  expect(hostProcess.systemTool).toHaveBeenCalledWith("icacls.exe");
  expect(await readFile(archive, "utf8")).toBe("unchanged");
});

test("unclaimed, nonempty and redirected targets are rejected before changing an ACL", async () => {
  const { root, home, target } = await fixture();
  const grant = mockAclGrant();
  for (const path of [home, join(home, "other"), join(root, "wsl2-" + "2".repeat(32))])
    await expect(prepareWslImportStorage(home, path)).rejects.toThrow("wsl_name_conflict");
  await assertHostDirectory(target, true); await writeFile(join(target, "existing"), "keep");
  await expect(prepareWslImportStorage(home, target)).rejects.toThrow("wsl_name_conflict");
  const linked = join(home, "wsl2-" + "3".repeat(32));
  await symlink(target, linked, "junction");
  await expect(prepareWslImportStorage(home, linked)).rejects.toThrow();
  expect(grant).not.toHaveBeenCalled();
  expect(await readFile(join(target, "existing"), "utf8")).toBe("keep");
});

test("a failed LocalSystem grant stops preparation before the import caller can continue", async () => {
  const { home, target } = await fixture();
  const grant = mockAclGrant();
  grant.mockRejectedValue(new Error("grant_failed"));
  await expect(prepareWslImportStorage(home, target)).rejects.toThrow("grant_failed");
});

async function windowsAcl(path: string): Promise<{
  owner: string; protected: boolean; rules: { sid: string; allow: boolean; fullControl: boolean; inheritable: boolean }[];
}> {
  const script = `
$env:PSModulePath = "$PSHOME\\Modules"
$ErrorActionPreference = 'Stop'
$acl = Get-Acl -LiteralPath $env:ABOT_WSL_TEST_PATH
$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
  [pscustomobject]@{ sid = $_.IdentityReference.Value; allow = $_.AccessControlType -eq 'Allow';
    fullControl = ($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl;
    inheritable = $_.InheritanceFlags -eq [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' }
})
[pscustomobject]@{ owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; protected = $acl.AreAccessRulesProtected; rules = $rules } | ConvertTo-Json -Depth 4 -Compress
`;
  const file = win32.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(file, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: { ...process.env, ABOT_WSL_TEST_PATH: path }, windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 });
  return JSON.parse(stdout);
}

test.skipIf(process.platform !== "win32")("Windows grants service access only to the empty VHD target and its children without elevation", async () => {
  const { home, target } = await fixture();
  const sibling = join(home, "private-sibling"); await assertHostDirectory(sibling, true);
  const homeBefore = await windowsAcl(home), siblingBefore = await windowsAcl(sibling);
  // First preparation creates the target; the second covers an existing empty
  // directory left by an interrupted import, without invoking WSL itself.
  await prepareWslImportStorage(home, target);
  await prepareWslImportStorage(home, target);
  const observed = await windowsAcl(target);
  expect(observed.protected).toBe(true);
  expect(observed.rules.map(rule => rule.sid).sort()).toEqual([observed.owner, "S-1-5-18"].sort());
  expect(observed.rules.find(rule => rule.sid === "S-1-5-18")).toMatchObject({ allow: true, fullControl: true, inheritable: true });
  expect(await windowsAcl(home)).toEqual(homeBefore);
  expect(await windowsAcl(sibling)).toEqual(siblingBefore);
  const vhd = join(target, "vhd-placeholder"); await writeFile(vhd, "fixture");
  expect((await windowsAcl(vhd)).rules.find(rule => rule.sid === "S-1-5-18")).toMatchObject({ allow: true, fullControl: true });
});
