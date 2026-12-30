import { posix } from "node:path";
import type { LinuxSandboxArch } from "./seccomp.js";

export type LinuxSandboxInput = Readonly<{
  directory: string; relativeCwd: string; command: string; stdin?: string; timeoutMs: number; signal?: AbortSignal;
}>;

export function linuxSandboxError(reason: string, cause?: unknown): Error {
  const code = `sandbox_linux_${reason}`;
  return Object.assign(new Error(code, { cause }), { code });
}

export function guestWorkingDirectory(relative: string): string {
  if (relative === "" || relative === ".") return "/work";
  if (posix.isAbsolute(relative) || /[\u0000-\u001f\u007f]/u.test(relative) ||
      relative.split("/").some(part => !part || part === "." || part === "..")) {
    throw linuxSandboxError("invalid_cwd");
  }
  return posix.join("/work", relative);
}

export function linuxSystemRoots(arch: LinuxSandboxArch) {
  const tuple = arch === "x64" ? "x86_64-linux-gnu" : "aarch64-linux-gnu";
  const libraries = "/usr/lib/" + tuple;
  return { libraries, required: ["/usr/bin", libraries], optional: ["/usr/share/nodejs", "/usr/lib/node_modules"] };
}

// Debian and Ubuntu link file's default lookup path to the compiled database.
export const fileMagicDatabase = "/usr/lib/file/magic.mgc";
const fileMagicLookup = "/usr/share/misc/magic.mgc";

/** Ubuntu's uutils package links ordinary commands into this fixed vendor tree. */
export const coreutilsVendorRoot = "/usr/lib/cargo/bin/coreutils";
export const coreutilsAliasLimit = 256;

export function coreutilsAlias(name: string) {
  if (name !== "[" && !/^[a-z][a-z0-9_-]{0,63}$/u.test(name)) return undefined;
  return { entry: "/usr/bin/" + name, source: "/usr/bin/gnu" + name, target: coreutilsVendorRoot + "/" + name };
}

/** Debian's update-alternatives links a command such as /usr/bin/awk to its name in this
 * directory, and that name to the selected program. */
export const alternativesDirectory = "/etc/alternatives";
const alternativeSelectionLimit = 512;
export type AlternativeSelection = Readonly<{ name: string; program: string }>;

function isAlternativeName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9+._-]{0,63}$/u.test(name);
}

export function alternativePaths(name: string) {
  if (!isAlternativeName(name)) return undefined;
  return { command: "/usr/bin/" + name, selection: alternativesDirectory + "/" + name };
}

export function isMountedGuestPath(path: string, roots: readonly string[]): boolean {
  if (path !== posix.normalize(path)) return false;
  if (path.endsWith("/")) return false;
  return roots.some(root => path.startsWith(root + "/"));
}

export function exceedsAlternativeSelectionLimit(count: number): boolean {
  return count > alternativeSelectionLimit;
}

function hasRepeatedAlternativeName(selections: readonly AlternativeSelection[]): boolean {
  return new Set(selections.map(selection => selection.name)).size !== selections.length;
}

function alternativeSelectionArgs(selections: readonly AlternativeSelection[], roots: readonly string[]): string[] {
  if (!selections.length) return [];
  if (exceedsAlternativeSelectionLimit(selections.length)) throw linuxSandboxError("alternatives_plan_invalid");
  if (hasRepeatedAlternativeName(selections)) throw linuxSandboxError("alternatives_plan_invalid");
  const args = ["--dir", "/etc", "--dir", alternativesDirectory];
  for (const { name, program } of selections) {
    const paths = alternativePaths(name);
    if (!paths) throw linuxSandboxError("alternatives_plan_invalid");
    if (!isMountedGuestPath(program, roots)) throw linuxSandboxError("alternatives_plan_invalid");
    args.push("--symlink", program, paths.selection);
  }
  return args;
}

// Set both the hard and soft limits, before acknowledging startup on FD 5.
// Node and the remote bridge each get a positive marker before forwarding any output.
const bootstrap = [
  'IFS= read -r grant <&6', '[ "$grant" = run ]', "exec 6<&-", "umask 077", "ulimit -c 0", "ulimit -f 32768", "ulimit -n 256",
  'ulimit -t "$2"', "printf R >&5", "exec 3<&- 4>&- 5>&-",
  'exec /bin/bash --noprofile --norc -c "$1"',
].join(" && ");

export function linuxSandboxArgs(
  input: LinuxSandboxInput, arch: LinuxSandboxArch, temp: string, roots: string[],
  coreutilsAliases: readonly string[] = [], alternativeSelections: readonly AlternativeSelection[] = [],
): string[] {
  const { libraries } = linuxSystemRoots(arch);
  const args = [
    "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts",
    "--as-pid-1", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/tmp",
    "--setenv", "PYTHONNOUSERSITE", "1",
    "--setenv", "NPM_CONFIG_IGNORE_SCRIPTS", "true", "--setenv", "NPM_CONFIG_OFFLINE", "true",
    "--setenv", "TMPDIR", "/tmp", "--setenv", "LANG", "C", "--setenv", "LC_ALL", "C",
    "--hostname", "abot-sandbox", "--dir", "/usr", "--dir", "/usr/lib", "--dir", "/dev",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
  ];
  for (const root of roots) {
    args.push("--ro-bind", root, root === fileMagicDatabase ? fileMagicLookup : root);
  }
  // Without /proc, bare Node can derive the wrong distro global search prefix.
  // This fixed, already mounted fallback follows normal project-local resolution.
  if (roots.includes("/usr/share/nodejs")) args.push("--setenv", "NODE_PATH", "/usr/share/nodejs");
  if (coreutilsAliases.length) {
    if (coreutilsAliases.length > coreutilsAliasLimit || new Set(coreutilsAliases).size !== coreutilsAliases.length) {
      throw linuxSandboxError("coreutils_layout_unsupported");
    }
    for (const directory of ["/usr/lib/cargo", "/usr/lib/cargo/bin", coreutilsVendorRoot]) args.push("--dir", directory);
    for (const name of coreutilsAliases) {
      const alias = coreutilsAlias(name);
      if (!alias) throw linuxSandboxError("coreutils_layout_unsupported");
      args.push("--symlink", alias.source, alias.target);
    }
  }
  args.push(...alternativeSelectionArgs(alternativeSelections, roots));
  if (arch === "x64") {
    args.push("--dir", "/lib64", "--symlink", libraries + "/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2");
  } else {
    args.push("--symlink", libraries + "/ld-linux-aarch64.so.1", "/usr/lib/ld-linux-aarch64.so.1");
  }
  for (const device of ["null", "zero", "urandom", "random"]) args.push("--dev-bind", "/dev/" + device, "/dev/" + device);
  args.push("--bind", input.directory, "/work", "--bind", temp, "/tmp", "--remount-ro", "/",
    "--chdir", guestWorkingDirectory(input.relativeCwd), "--seccomp", "3", "--json-status-fd", "4", "--",
    "/bin/bash", "--noprofile", "--norc", "-c", bootstrap, "abot", input.command, String(Math.ceil(input.timeoutMs / 1000)));
  return args;
}
