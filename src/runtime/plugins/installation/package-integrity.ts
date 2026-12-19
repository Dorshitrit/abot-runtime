import { createHash, type Hash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PluginInstallError } from "../../../plugin-contract/install-source.js";

export function hashPluginFile(
  hash: Hash,
  relative: string,
  bytes: Buffer,
): void {
  hash
    .update(relative)
    .update("\0")
    .update(String(bytes.length))
    .update("\0")
    .update(bytes);
}

function changedPackage(): never {
  throw new PluginInstallError(
    "plugin_package_modified",
    "Plugin files changed locally. Preserve the local changes and restore the installed package before updating.",
    409,
  );
}

/** Match the archive digest before moving any installed files. Never follow links. */
export function verifyPluginTree(root: string, digest: string): void {
  if (!lstatSync(root).isDirectory()) return changedPackage();
  const pending = [""];
  const files: string[] = [];
  let total = 0;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const relative = dir ? dir + "/" + entry.name : entry.name;
      if (relative === ".abot-install.json") continue;
      if (relative.length > 1024 || files.length + pending.length >= 2000)
        return changedPackage();
      if (entry.isDirectory()) {
        pending.push(relative);
        continue;
      }
      if (!entry.isFile()) return changedPackage();
      files.push(relative);
    }
  }
  const hash = createHash("sha256");
  for (const relative of files.sort((a, b) => a.localeCompare(b, "en"))) {
    const path = join(root, relative);
    const stat = lstatSync(path);
    total += stat.size;
    if (!stat.isFile() || total > 64 * 1024 * 1024) return changedPackage();
    hashPluginFile(hash, relative, readFileSync(path));
  }
  if (hash.digest("hex") !== digest) changedPackage();
}
