import { execFile } from "node:child_process";
import { lstat, readlink, realpath } from "node:fs/promises";
import { posix } from "node:path";
import { promisify } from "node:util";
import { coreutilsAlias, fileMagicDatabase, linuxSandboxError } from "./plan.js";

export async function systemPath(path: string, file = false): Promise<void> {
  const [stat, actual] = await Promise.all([lstat(path), realpath(path)]);
  if (path !== actual || stat.uid !== 0 || (stat.mode & 0o022) !== 0 ||
      (file ? !stat.isFile() || (stat.mode & 0o6000) !== 0 || (stat.mode & 0o111) === 0 : !stat.isDirectory())) {
    throw linuxSandboxError("system_tools_untrusted");
  }
}

/** Validate every directory that leads to a system package root. */
export async function systemDirectoryTree(path: string): Promise<void> {
  if (!path.startsWith("/")) throw linuxSandboxError("system_tools_untrusted");
  await systemPath("/");
  const segments = path.split("/").slice(1);
  for (let depth = 1; depth <= segments.length; depth++) {
    await systemPath("/" + segments.slice(0, depth).join("/"));
  }
}

/** Use the packaged database directly, without following the host's magic symlinks. */
export async function discoverFileMagic(mounts: readonly string[]): Promise<string[]> {
  const directory = posix.dirname(fileMagicDatabase);
  if (mounts.includes(directory) || mounts.includes(fileMagicDatabase)) return [];
  try {
    await systemPath("/usr/bin/file", true);
    await systemDirectoryTree(directory);
    const stat = await lstat(fileMagicDatabase);
    if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || stat.size === 0) return [];
    if ((stat.mode & 0o6022) !== 0 || (stat.mode & 0o004) === 0) return [];
    return [fileMagicDatabase];
  } catch {
    // Missing or untrusted optional data must not prevent unrelated commands.
    return [];
  }
}

export async function mountedExecutable(entry: string, roots: string[], coreutilsAliases: readonly string[] = []): Promise<void> {
  // Debian npm is commonly a symlink into /usr/share/nodejs. Its entire
  // resolution chain must work with exactly the mounts supplied to bwrap.
  const aliases = new Map(coreutilsAliases.map(name => {
    const alias = coreutilsAlias(name);
    if (!alias) throw linuxSandboxError("coreutils_layout_unsupported");
    return [alias.target, alias.source];
  }));
  let path = entry;
  for (let hops = 0; hops < 16; hops++) {
    path = aliases.get(path) ?? path;
    if (!roots.some(root => path.startsWith(root + "/"))) throw linuxSandboxError("tool_outside_guest");
    await systemPath(posix.dirname(path));
    const stat = await lstat(path);
    if (!stat.isSymbolicLink()) { await systemPath(path, true); return; }
    if (stat.uid !== 0) throw linuxSandboxError("system_tools_untrusted");
    path = posix.resolve(posix.dirname(path), await readlink(path));
  }
  throw linuxSandboxError("tool_link_unresolved");
}

const enforcingOptions = ["--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-net", "--unshare-ipc",
  "--unshare-uts", "--as-pid-1", "--die-with-parent", "--new-session", "--clearenv", "--cap-drop",
  "--dev-bind", "--ro-bind", "--bind", "--remount-ro", "--json-status-fd", "--seccomp"];

export function bubblewrapSupportsPolicy(help: string): boolean {
  const options = new Set(help.match(/--[a-z][a-z0-9-]*/gu));
  return enforcingOptions.every(option => options.has(option));
}

export async function verifyBubblewrapOptions(): Promise<void> {
  // --help only inspects the installed tool's interface. Runtime dispatch
  // still requires the launch handshake and an authenticated completion.
  try {
    const { stdout, stderr } = await promisify(execFile)("/usr/bin/bwrap", ["--help"], {
      cwd: "/", env: {}, timeout: 5000, maxBuffer: 128 * 1024, encoding: "utf8",
    });
    if (bubblewrapSupportsPolicy(stdout + stderr)) return;
  } catch { /* unsupported or unusable provider */ }
  throw linuxSandboxError("bubblewrap_features_required");
}
