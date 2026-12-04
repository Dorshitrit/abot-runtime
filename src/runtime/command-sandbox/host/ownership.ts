import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { normalize, join } from "node:path";
import { assertPrivateRuntimeAccess } from "../../local-host/private-access.js";
import { ensurePrivateRuntimeDirectory } from "../../local-host/private-directory.js";
import { hostHome } from "./process.js";

export async function assertHostDirectory(path: string, create = false): Promise<void> {
  if (create) await ensurePrivateRuntimeDirectory(path);
  const stat = await lstat(path);
  if (!stat.isDirectory() || normalize(await realpath(path)) !== normalize(path)) throw new Error("host_storage_untrusted");
  await assertPrivateRuntimeAccess(path, stat, "host_storage_untrusted");
}

export async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function readIdentity(create = false): Promise<string> {
  await assertHostDirectory(hostHome(), create);
  const path = join(hostHome(), "identity");
  if (create && !await exists(path)) {
    // Only setup owns creation, under the cross-process setup lock.
    await replacePrivateFile(path, randomBytes(32).toString("hex"));
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64) throw new Error("guest_identity_invalid");
  await assertPrivateRuntimeAccess(path, stat, "guest_identity_invalid");
  const identity = await readFile(path, "utf8");
  if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("guest_identity_invalid");
  return identity;
}

export async function replacePrivateFile(path: string, value: string) {
  const temporary = path + "." + randomBytes(12).toString("hex") + ".tmp";
  try {
    await writeFile(temporary, value, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}
