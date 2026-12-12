import { assertWindowsWslVersion } from "./wsl-version.js";
import type { ReportPreparation } from "./preparation-progress.js";
import { recoverSetupStage, withSetupStage } from "./setup-stage.js";
import { downloadPinnedImage } from "./download.js";
import { writeFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { bootstrapGuest, sha256, wslConfiguration } from "./bootstrap.js";
import { wslBinfmtPaths, wslBinfmtPolicy } from "./wsl-binfmt.js";
import { ensureImportedWsl, installedWsl } from "./wsl-installation.js";
import { prepareWslImportStorage } from "./wsl-storage.js";
import { wslAccountReadOnlyCheck } from "./wsl-account.js";
import { assertHostDirectory } from "./ownership.js";
import { hostEnvironment, hostHome, runHost, systemTool, wslName, type HostInvocation } from "./process.js";

// Source: Microsoft's WSL distributions/DistributionInfo.json, Ubuntu 26.04.1.
const images = {
  x64: { url: "https://releases.ubuntu.com/26.04.1/ubuntu-26.04.1-wsl-amd64.wsl", sha: "48d56724b5c8e60f24893e83e73bbb58c60b3ca22fba3da977075420acd54104" },
  arm64: { url: "https://cdimages.ubuntu.com/releases/26.04.1/release/ubuntu-26.04.1-wsl-arm64.wsl", sha: "c7d893d7ccb291009e6096c5a946937337b6fd4c426f11b6541f6cd2bf894f7d" },
};
function pinnedImage() {
  if (process.arch !== "x64" && process.arch !== "arm64") throw new Error("unsupported_architecture");
  return images[process.arch];
}

async function downloadImage(path: string) {
  const image = pinnedImage();
  await downloadPinnedImage(path, image.url, image.sha, 2 * 1024 ** 3, ["releases.ubuntu.com", "cdimages.ubuntu.com"]);
}

const registryScript = [
  "$ErrorActionPreference='Stop'",
  "$root=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Lxss')",
  "if ($null -eq $root) { exit 0 }",
  "foreach ($id in $root.GetSubKeyNames()) {",
  " $key=$root.OpenSubKey($id)",
  " if ($null -ne $key -and $key.GetValue('DistributionName') -ieq 'ABot-Sandbox') {",
  "  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
  "  [Console]::WriteLine($id); [Console]::WriteLine($key.GetValue('Version')); [Console]::WriteLine($key.GetValue('BasePath'))",
  " }",
  "}",
].join("\n");

export function registryOwnership(value: string, expected: string): string | undefined {
  if (!value.trim()) return undefined;
  const [id, version, path, ...other] = value.trim().split(/\r?\n/);
  if (!/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i.test(id) || version !== "2" || !path || other.length ||
      win32.normalize(path.replace(/^\\\\\?\\/u, "")).toLowerCase() !== win32.normalize(expected).toLowerCase())
    throw new Error("wsl_name_conflict");
  return id.toLowerCase();
}
async function wslRegistration(path: string) {
  const env = hostEnvironment("win32");
  const file = win32.join(env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const observed = await runHost({ file, env, args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(registryScript, "utf16le").toString("base64")] }, { stage: "wsl_registration" });
  return registryOwnership(observed, path);
}

export function wslShellFor(user: "root" | "abot" | "nobody"): HostInvocation {
  return { file: systemTool("wsl.exe"), env: hostEnvironment("win32"), args: ["--distribution", wslName, "--user", user, "--cd", "/", "--exec"] };
}

// A stopped guest that WSL enters as nobody waits about ten seconds for a systemd user session
// that account never gets. Root only starts the read-only check, which runs after the drop to nobody.
const asNobody = ["/usr/bin/setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "--no-new-privs"];

export async function wslShell(identity: string, signal?: AbortSignal, runningOnly = false): Promise<HostInvocation & {registrationId?: string}> {
  await assertWindowsWslVersion(signal);
  const receipt = await installedWsl(hostHome(), identity);
  if (await wslRegistration(receipt.path) !== receipt.id) throw new Error("wsl_name_conflict");
  await assertHostDirectory(receipt.path);
  const cmd = wslShellFor("abot");
  if (runningOnly) {
    const output = await runHost({ ...cmd, args: ["--list", "--running", "--quiet"] }, { signal, stage: "wsl_running" });
    if (!output.replace(/\0/g, "").split(/\r?\n/).some(s => s.trim().toLowerCase() === wslName.toLowerCase()))
      throw new Error("wsl_guest_stopped");
  }
  const inspection = wslShellFor("root");
  await runHost({ ...inspection, args: [...inspection.args, ...asNobody, "/bin/sh", "-s"] },
    { input: Buffer.from("set -eu\nexport PATH=/usr/sbin:/usr/bin:/sbin:/bin\n" + wslAccountReadOnlyCheck),
      signal, stage: "wsl_account_prelogin" });
  return {...cmd, registrationId: receipt.id};
}

// Repack the verified image without extracting Linux entries onto Windows. An
// mtree supplies Unix ownership and mode for new entries independently of NTFS.
export async function configureWslImage(staging: string, identity: string): Promise<string> {
  const files = [
    { path: "etc/wsl.conf", source: "wsl.conf" },
    { path: "etc/abot-sandbox-installation", source: "installation" },
    ...wslBinfmtPaths.map(path => ({ path, source: "binfmt-policy" })),
  ];
  const manifest = [
    "#mtree",
    "/set uid=0 gid=0",
    ...wslBinfmtPaths.map(path => "./" + posix.dirname(path) + " type=dir mode=0755"),
    ...files.map(({ path, source }) => "./" + path + " type=file mode=0644 contents=" + source),
    "",
  ].join("\n");
  await Promise.all([
    writeFile(join(staging, "wsl.conf"), wslConfiguration, { flag: "wx" }),
    writeFile(join(staging, "installation"), identity + "\n", { flag: "wx" }),
    writeFile(join(staging, "binfmt-policy"), wslBinfmtPolicy, { flag: "wx" }),
    writeFile(join(staging, "configuration.mtree"), manifest, { flag: "wx" }),
  ]);
  const prepared = join(staging, "abot.tar");
  const tar = { file: systemTool("tar.exe"), env: hostEnvironment("win32"), cwd: staging };
  const exclusions = files.flatMap(({ path }) => ["--exclude", path, "--exclude", "./" + path]);
  await runHost({ ...tar, args: ["-cf", prepared, ...exclusions, "@ubuntu.wsl"] },
    { timeout: 15 * 60_000, stage: "wsl_image_repack" });
  await runHost({ ...tar, args: ["-rf", prepared, "@configuration.mtree"] },
    { timeout: 15 * 60_000, stage: "wsl_image_configuration" });
  return prepared;
}

async function importGuest(identity: string, path: string, report?: ReportPreparation) {
  await withSetupStage(hostHome(), "wsl-image", identity, async staging => {
    report?.("wsl_download");
    await downloadImage(join(staging, "ubuntu.wsl"));
    report?.("wsl_image");
    const prepared = await configureWslImage(staging, identity);
    await prepareWslImportStorage(hostHome(), path);
    report?.("wsl_import");
    await runHost({ file: systemTool("wsl.exe"), env: hostEnvironment("win32"), args: ["--import", wslName, path, prepared, "--version", "2"] }, { timeout: 15 * 60_000, stage: "wsl_import" });
  });
}

export async function prepareWsl(identity: string, entry: Buffer, report?: ReportPreparation) {
  report?.("wsl_check");
  await assertWindowsWslVersion();
  await recoverSetupStage(hostHome(), "wsl-image", identity);
  await ensureImportedWsl(hostHome(), identity, pinnedImage().sha, {
    registration: wslRegistration,
    import: path => importGuest(identity, path, report),
    verifyIdentity: async () => {
      report?.("wsl_start");
      const probe = wslShellFor("nobody");
      const markers = ["/etc/abot-sandbox-installation", "/etc/wsl.conf"];
      const actual = await runHost({ ...probe, args: [...probe.args, "/usr/bin/sha256sum", ...markers] }, { stage: "wsl_identity" });
      const expected = [sha256(identity + "\n") + "  " + markers[0], sha256(wslConfiguration) + "  " + markers[1]].join("\n");
      if (actual.trim() !== expected) throw new Error("guest_identity_invalid");
    },
  });
  report?.("wsl_start");
  await wslShell(identity);
  report?.("wsl_install");
  const root = wslShellFor("root");
  await runHost({ ...root, args: [...root.args, "/bin/sh", "-s"] },
    { input: Buffer.from(bootstrapGuest(identity, entry, "wsl")), timeout: 15 * 60_000, stage: "guest_bootstrap" });
}
