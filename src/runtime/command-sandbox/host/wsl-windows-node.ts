import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { COMPANION_NODE_DISTRIBUTIONS, COMPANION_NODE_VERSION } from "../../../web-ui/system-host-setup/node-distribution.js";
import { downloadPinnedImage } from "./download.js";
import { assertHostDirectory, exists } from "./ownership.js";
import { hostHome } from "./process.js";

export type WindowsNodeArch = "x64" | "arm64";
const maxBytes = 160 * 1024 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

async function verifiedWindowsExecutable(directory: string, digest: string) {
  await assertHostDirectory(directory);
  const entries = await readdir(directory);
  if (entries.length !== 1 || entries[0] !== "node.exe") throw new Error("guest_image_invalid");
  const path = join(directory, "node.exe");
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o500 ||
        stat.size <= 0 || stat.size > maxBytes) throw new Error("guest_image_invalid");
    const hash = createHash("sha256");
    for await (const part of fd.createReadStream({ autoClose: false, end: stat.size - 1 })) hash.update(part);
    if (hash.digest("hex") !== digest) throw new Error("guest_image_invalid");
    return path;
  } finally { await fd.close(); }
}

// Store applications may read their immutable bundled engine, but Windows can deny launching
// that executable outside the package. Stage the same official bytes in the private cache.
async function copyPinnedStoreNode(source: string, stage: string, digest: string) {
  const target = join(stage, "node.exe");
  try {
    const stat = await lstat(source);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return false;
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await chmod(target, 0o500);
    await verifiedWindowsExecutable(stage, digest);
    return true;
  } catch {
    // The Store can update concurrently, or carry a different official Node version.
    await rm(target, {force: true});
    return false;
  }
}

/** Install only on explicit setup. Every use authenticates the executable in its own private directory. */
export async function privateWindowsNode(arch: WindowsNodeArch, provision: boolean, storeNode?: string): Promise<string> {
  const { executableSha256: digest } = COMPANION_NODE_DISTRIBUTIONS[`win-${arch}`];
  const root = hostHome();
  const directory = join(root, "windows-node-" + COMPANION_NODE_VERSION + "-" + arch);
  try { await assertHostDirectory(root, provision); }
  catch (error) { if (missing(error) && !provision) throw new Error("wsl_windows_node_unavailable"); throw error; }
  if (await exists(directory)) return verifiedWindowsExecutable(directory, digest);
  if (!provision) throw new Error("wsl_windows_node_unavailable");
  const staging = await mkdtemp(join(root, ".windows-node-"));
  try {
    const target = join(staging, "node.exe");
    if (!storeNode || !await copyPinnedStoreNode(storeNode, staging, digest)) {
      await downloadPinnedImage(target, "https://nodejs.org/dist/" + COMPANION_NODE_VERSION + "/win-" + arch + "/node.exe",
        digest, maxBytes, ["nodejs.org"]);
      await chmod(target, 0o500);
      await verifiedWindowsExecutable(staging, digest);
    }
    try { await rename(staging, directory); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    return await verifiedWindowsExecutable(directory, digest);
  } finally { await rm(staging, {recursive: true, force: true}); }
}
