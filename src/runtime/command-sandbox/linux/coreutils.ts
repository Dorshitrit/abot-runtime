import { lstat, readdir, readlink } from "node:fs/promises";
import { posix } from "node:path";
import { coreutilsAlias, coreutilsAliasLimit, coreutilsVendorRoot, linuxSandboxError } from "./plan.js";
import { systemDirectoryTree, systemPath } from "./tools.js";

/** Use Ubuntu's co-installed GNU executables only in the isolated filesystem view.
 * The Rust tree is inspected for package layout, but no part of it is mounted. */
export async function discoverCoreutilsAliases(): Promise<string[]> {
  const env = coreutilsAlias("env")!;
  const entry = await lstat(env.entry);
  if (!entry.isSymbolicLink() || posix.resolve("/usr/bin", await readlink(env.entry)) !== env.target) return [];
  await systemDirectoryTree(coreutilsVendorRoot);
  await systemDirectoryTree("/usr/bin");
  const names = await readdir(coreutilsVendorRoot);
  if (names.length > coreutilsAliasLimit) throw linuxSandboxError("coreutils_layout_unsupported");
  const aliases: string[] = [];
  for (const name of names.sort()) {
    const alias = coreutilsAlias(name);
    if (!alias) continue;
    try {
      const link = await lstat(alias.entry);
      if (!link.isSymbolicLink() || posix.resolve("/usr/bin", await readlink(alias.entry)) !== alias.target) continue;
      if (link.uid !== 0) throw linuxSandboxError("system_tools_untrusted");
      // Both payloads must have the expected trusted package shape. Only the
      // already mounted GNU payload is reachable from the generated alias.
      await systemPath(alias.target, true);
      await systemPath(alias.source, true);
      aliases.push(name);
    } catch (error) {
      // Rust-only commands have no GNU counterpart and remain unavailable.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!["env", "cat", "ls"].every(name => aliases.includes(name))) {
    throw linuxSandboxError("coreutils_layout_unsupported");
  }
  return aliases;
}
