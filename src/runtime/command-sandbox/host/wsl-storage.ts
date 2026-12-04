import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import { assertHostDirectory } from "./ownership.js";
import { hostEnvironment, runHost, systemTool } from "./process.js";

function isClaimedWslStoragePath(home: string, path: string): boolean {
  return dirname(path) === home && /^wsl2-[a-f0-9]{32}$/.test(basename(path));
}

export async function verifyWslDisk(path: string, passive = false) {
  if (!passive) await assertHostDirectory(path);
  const disk = join(path, "ext4.vhdx");
  const stat = await lstat(disk);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || normalize(await realpath(disk)) !== normalize(disk))
    throw new Error("wsl_name_conflict");
}

/** Only allocation consults sibling storage. Old versions could rotate the
 * receipt and leave an unregistered disk in a former private install path. */
export async function assertNoWslImportDisk(home: string) {
  await assertHostDirectory(home);
  for (const item of await readdir(home, {withFileTypes: true})) {
    if (!/^wsl2(?:-[a-f0-9]{32})?$/i.test(item.name)) continue;
    if (!item.isDirectory()) throw new Error("wsl_name_conflict");
    const path = join(home, item.name);
    await assertHostDirectory(path);
    const files = await readdir(path, {withFileTypes: true});
    if (files.some(file => file.isFile() && file.name.toLowerCase() === "ext4.vhdx"))
      throw new Error("wsl_sandbox_disk_exists");
    if (files.length) throw new Error("wsl_name_conflict");
  }
}

/** The WSL service opens its VHD as LocalSystem. Only the claimed, empty VHD
 * target receives that access; the host store and source archive remain private. */
export async function prepareWslImportStorage(home: string, path: string): Promise<void> {
  if (!isClaimedWslStoragePath(home, path)) throw new Error("wsl_name_conflict");
  await assertHostDirectory(home);
  await assertHostDirectory(path, true);
  // A prior WSL service operation may have finished while the single source
  // archive was being prepared. Recheck before changing ACLs or importing.
  await assertNoWslImportDisk(home);
  await runHost({ file: systemTool("icacls.exe"), env: hostEnvironment("win32"),
    args: [path, "/grant", "*S-1-5-18:(OI)(CI)F"] }, { timeout: 10_000, stage: "wsl_storage_access" });
  await assertHostDirectory(path);
}
