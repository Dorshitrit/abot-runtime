import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDigest, readVerifiedSandboxDigest } from "./helper-state.js";
import { startExistingLima, verifyExistingLima } from "./lima-helper-update.js";
import { pendingLimaSetup } from "./lima-installation.js";
import { readIdentity } from "./ownership.js";
import { hostHome } from "./process.js";
import { installedWsl } from "./wsl-installation.js";
import { wslShell } from "./wsl.js";

export const verifyExistingWslDisk = (identity: string, passive: boolean) => installedWsl(hostHome(), identity, passive);

async function nativeInstallation(identity: string, passive: boolean) {
  if (await readVerifiedSandboxDigest(identity, passive)) return true;
  const uid = process.getuid?.();
  if (!uid) return false;
  const root = "/usr/local/lib/abot-sandbox";
  const marker = join(root, "installation-" + uid);
  for (const path of ["/usr", "/usr/local", "/usr/local/lib", root, marker]) {
    const stat = await lstat(path);
    if ((path === marker ? !stat.isFile() || stat.nlink !== 1 || stat.size !== 65 : !stat.isDirectory()) ||
        stat.uid !== 0 || (stat.mode & 0o022) !== 0) throw new Error("host_storage_untrusted");
  }
  return (await readFile(marker, "utf8")) === identity + "\n";
}

/** Passive results only determine whether to offer maintenance. Every active
 * path rechecks host ownership and the managed registration before waking it. */
export async function isExistingSandboxInstallation(identity: string, passive: boolean): Promise<boolean> {
  if (!isDigest(identity)) return false;
  try {
    switch (process.platform) {
      case "darwin":
        if (await pendingLimaSetup(identity)) return false;
        await verifyExistingLima(identity); return true;
      case "win32": await verifyExistingWslDisk(identity, passive); return true;
      case "linux": return await nativeInstallation(identity, passive);
      default: return false;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as Error).message === "wsl_guest_missing") return false;
    throw error;
  }
}

/** Existing installations only. No fallback to the first-time setup flow. */
export async function startExistingSandbox(identity: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (await readIdentity() !== identity) throw new Error("guest_identity_invalid");
  if (!await isExistingSandboxInstallation(identity, false)) throw new Error("guest_verification_failed");
  signal?.throwIfAborted();
  if (process.platform === "darwin") await startExistingLima(identity, signal);
  if (process.platform === "win32") await wslShell(identity, signal);
}
