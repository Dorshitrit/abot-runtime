import { lstat, opendir, readFile, readlink, realpath } from "node:fs/promises";
import { posix } from "node:path";
import { linuxSandboxError } from "./plan.js";
import type { LinuxSandboxArch } from "./seccomp.js";
import { systemDirectoryTree, systemPath } from "./tools.js";

const packageInfo = "/var/lib/dpkg/info";
const excluded = /^(?:site-packages|dist-packages|sitecustomize(?:\..*)?|usercustomize(?:\..*)?)$/u;

async function optionalStat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

async function verifyLibraryFile(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o6022) !== 0)
    throw linuxSandboxError("system_tools_untrusted");
  return stat;
}

// Debian uses architecture-qualified package lists for Multi-Arch: same packages.
async function packageManifest(name: string, architecture: string): Promise<string | undefined> {
  for (const suffix of [":" + architecture, ""]) {
    const path = packageInfo + "/" + name + suffix + ".list";
    if (!await optionalStat(path)) continue;
    const stat = await verifyLibraryFile(path);
    if (stat.size > 512 * 1024) throw linuxSandboxError("python_layout_unsupported");
    return readFile(path, "utf8");
  }
}

/** Only expose the distro-default interpreter's packaged stdlib. Never run host Python for discovery. */
export async function discoverPythonRoots(arch: LinuxSandboxArch, mounts: readonly string[]): Promise<string[]> {
  const executable = "/usr/bin/python3";
  const entry = await optionalStat(executable);
  if (!entry) return [];
  if (!entry.isSymbolicLink() || entry.uid !== 0) throw linuxSandboxError("python_layout_unsupported");
  await systemDirectoryTree("/usr/bin");
  const target = await readlink(executable);
  const name = /^(?:\/usr\/bin\/)?(python3\.[1-9]\d?)$/u.exec(target)?.[1];
  if (!name) throw linuxSandboxError("python_layout_unsupported");
  await systemPath("/usr/bin/" + name, true);
  const root = "/usr/lib/" + name;
  if (mounts.some(path => path === root || path.startsWith(root + "/"))) throw linuxSandboxError("unexpected_submount");
  await systemDirectoryTree(root);
  await systemDirectoryTree(packageInfo);
  const architecture = arch === "x64" ? "amd64" : "arm64";
  const multiarch = "/usr/lib/" + (arch === "x64" ? "x86_64" : "aarch64") + "-linux-gnu/" + name;
  const [minimal, stdlib] = await Promise.all(["minimal", "stdlib"].map(component =>
    packageManifest("lib" + name + "-" + component, architecture)));
  if (!minimal) throw linuxSandboxError("python_layout_unsupported");
  const registered = new Set<string>();
  for (const path of (minimal + "\n" + (stdlib ?? "")).split("\n")) {
    if (!path.startsWith(root + "/") && !path.startsWith(multiarch + "/")) continue;
    if (path !== posix.normalize(path) || path.split("/").some(part => excluded.test(part))) continue;
    registered.add(path);
    if (registered.size > 4096) throw linuxSandboxError("python_layout_unsupported");
  }
  const landmarks = [root + "/encodings/__init__.py", root + "/os.py"];
  for (const path of landmarks) {
    if (!registered.has(path)) throw linuxSandboxError("python_layout_unsupported");
    await verifyLibraryFile(path);
  }

  // A package directory is one bind only when all its contents belong to this stdlib.
  // Unknown trees (including installed site packages) stay outside the namespace.
  const cacheName = new RegExp("^([A-Za-z_][A-Za-z0-9_]*)\\.cpython-3" + name.slice("python3.".length) + "(?:\\.opt-[12])?\\.pyc$", "u");
  let inspected = 0;
  async function select(directory: string): Promise<{complete: boolean; paths: string[]}> {
    await systemPath(directory);
    const paths: string[] = [];
    let complete = true;
    for await (const child of await opendir(directory)) {
      if (++inspected > 8192) throw linuxSandboxError("python_layout_unsupported");
      const path = directory + "/" + child.name;
      const cached = posix.basename(directory) === "__pycache__" && cacheName.exec(child.name)?.[1];
      const packageCache = child.name === "__pycache__" && child.isDirectory();
      if (!registered.has(path) && !packageCache && !(cached && registered.has(posix.dirname(directory) + "/" + cached + ".py"))) {
        complete = false;
        continue;
      }
      if (child.isDirectory()) {
        const subtree = await select(path);
        paths.push(...subtree.paths);
        if (!subtree.complete) complete = false;
        continue;
      }
      if (child.isSymbolicLink()) {
        if ((await lstat(path)).uid !== 0) throw linuxSandboxError("system_tools_untrusted");
        const destination = await realpath(path);
        if (!registered.has(destination)) { complete = false; continue; }
        await systemDirectoryTree(posix.dirname(destination));
        await verifyLibraryFile(destination);
      } else {
        await verifyLibraryFile(path);
      }
      paths.push(path);
    }
    return {complete, paths: complete && directory !== root ? [directory] : paths};
  }
  const selected = await select(root);
  if (selected.paths.length > 1024) throw linuxSandboxError("python_layout_unsupported");
  return selected.paths.sort();
}
