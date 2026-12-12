import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { capturedIdentity, workspaceLimits } from "./contracts.js";
import { excludedInventoryNames, isWithin } from "./policy.js";

export type GitInventory = Readonly<{ files: Set<string>; directories: Set<string> }>;

export async function systemGit(): Promise<string | undefined> {
  const candidates = process.platform === "win32"
    ? [join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe")]
    : ["/usr/bin/git", "/bin/git"];
  for (const candidate of candidates) {
    try { await access(candidate); return candidate; } catch { /* Try another fixed system location. */ }
  }
}

export function workspaceGitPolicy() {
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const env: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: nullDevice,
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_SYSTEM: nullDevice, GIT_ATTR_NOSYSTEM: "1", LC_ALL: "C",
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) };
  const args = ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
    "-c", "core.hooksPath=" + nullDevice, "-c", "core.excludesFile=" + nullDevice];
  return {env, args};
}

export async function workspaceIgnoreContext(root: string, dedicated: boolean, signal?: AbortSignal) {
  const git = await systemGit(), {args, env} = workspaceGitPolicy();
  const stamp = (kind: string, ids?: unknown) => createHash("sha256").update(JSON.stringify([kind, ids])).digest("hex");
  const exists = async (path: string) => lstat(path, {bigint: true}).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  try {
    const local = await exists(join(root, ".git"));
    if (dedicated && !local) return {git, stamp: stamp("standalone"), standalone: true};
    if (!git) {
      for (let path = root;; path = dirname(path)) {
        if (await exists(join(path, ".git"))) return {};
        if (dirname(path) === path) break;
      }
      return {stamp: stamp("standalone"), standalone: true};
    }
    let output: string;
    try {
      output = (await promisify(execFile)(git, [...args, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "info/exclude"],
        {cwd: root, env, windowsHide: true, maxBuffer: 32_768, timeout: 4000, signal})).stdout;
    } catch (error) {
      const failure = error as {code?: number; stderr?: string};
      if (failure.code === 128 && !local && failure.stderr?.includes("not a git repository"))
        return {git, stamp: stamp("standalone"), standalone: true};
      return {};
    }
    const [top, exclude, extra] = output.trimEnd().split(/\r?\n/u);
    if (!top || !exclude || extra || !isAbsolute(top) || !isAbsolute(exclude) || !isWithin(top, root)) return {};
    // These rules may live outside the selected project. Keep only a host-side
    // identity digest; no rule contents or private Git paths enter the copied tree.
    const paths = [exclude];
    for (let path = root; relative(top, path) !== "";) {
      const parent = dirname(path);
      if (parent === path) return {};
      paths.push(join(parent, ".gitignore"));
      path = parent;
    }
    const identities = await Promise.all(paths.map(async path => {
      const stat = await exists(path);
      if (stat && !stat.isFile()) throw new Error("sandbox_workspace_ignore_unverified");
      return [path, stat ? capturedIdentity(stat) : null];
    }));
    return {git, stamp: stamp("repository", [top, identities]), standalone: false};
  } catch { signal?.throwIfAborted(); return {}; }
}

async function withEmptyIndex<T>(root: string, scratchParent: string, run: (args: string[]) => Promise<T>) {
  const emptyGit = await mkdtemp(join(scratchParent, "sandbox-inventory-"));
  try {
    await mkdir(join(emptyGit, "objects"), { mode: 0o700 });
    await mkdir(join(emptyGit, "refs"), { mode: 0o700 });
    await writeFile(join(emptyGit, "HEAD"), "ref: refs/heads/empty\n", { mode: 0o600 });
    return await run(["--git-dir=" + emptyGit, "--work-tree=" + root]);
  } finally { await rm(emptyGit, { recursive: true, force: true }); }
}

/** Check only names admitted to the copy. Git honors tracked files and can
 * evaluate a newly ignored name even if the original has since been moved. */
export async function checkStagedIgnores(root: string, scratchParent: string, signal: AbortSignal,
  context: Awaited<ReturnType<typeof workspaceIgnoreContext>>, paths: string[]) {
  if (!paths.length) return;
  const {git, standalone, stamp} = context;
  if (!git || !stamp) throw new Error("sandbox_workspace_ignore_unavailable");
  const {args, env} = workspaceGitPolicy();
  const run = async (extra: string[]) => {
    const check = promisify(execFile)(git, [...extra, ...args, "check-ignore", "--stdin", "-z"],
      {cwd: root, env, windowsHide: true, maxBuffer: 3 * 1024 * 1024, timeout: 8_000, signal});
    const input = check.child.stdin!;
    input.on("error", () => check.child.kill());
    input.end(paths.join("\0") + "\0");
    try { await check; }
    catch (error) {
      signal.throwIfAborted();
      // Exit 1 means no input path matched an exclusion.
      if ((error as {code?: number}).code === 1 && input.writableFinished && !input.errored) return;
      throw new Error("sandbox_workspace_ignore_unavailable");
    }
    throw new Error("sandbox_workspace_changed");
  };
  return standalone ? withEmptyIndex(root, scratchParent, run) : run([]);
}

export async function gitWorkspaceInventory(root: string, scratchParent: string, signal: AbortSignal, exclusions: readonly string[],
  dedicatedWork = false, candidateDirectories?: readonly string[]): Promise<GitInventory | undefined> {
  const executable = await systemGit();
  if (!executable) {
    if (await lstat(join(root, ".git")).catch(() => undefined)) throw new Error("sandbox_workspace_git_unavailable");
    return;
  }
  const {args: flags, env} = workspaceGitPolicy();
  const args = [...flags, "--literal-pathspecs",
    "ls-files", ...(candidateDirectories ? ["--directory"] : ["--cached"]), "--others", "--exclude-standard", ...excludedInventoryNames.map(name => "--exclude=" + name),
    ...exclusions.filter(path => isWithin(root, path)).map(path =>
      "--exclude=/" + relative(root, path).split(sep).join("/").replace(/([\\*?\[\]])/gu, "\\$1")),
    "-z", "--"];
  const runPaths = async (extraArgs: string[], paths: readonly string[]) => (await promisify(execFile)(executable, [...extraArgs, ...args, ...paths], {
    cwd: root, env, encoding: "buffer", windowsHide: true, maxBuffer: 3 * 1024 * 1024, timeout: 8_000, signal,
  })).stdout;
  const run = async (extraArgs: string[]) => {
    if (!candidateDirectories) return runPaths(extraArgs, ["."]);
    // Send literal pathspecs in bounded batches, including on Windows.
    const chunks: Buffer[] = [];
    let batch: string[] = [], length = 0;
    for (const name of candidateDirectories) {
      if (length + name.length + 4 > 16_384 && batch.length) {
        chunks.push(await runPaths(extraArgs, batch));
        batch = []; length = 0;
      }
      batch.push(name + "/"); length += name.length + 4;
    }
    if (batch.length) chunks.push(await runPaths(extraArgs, batch));
    return Buffer.concat(chunks);
  };
  const localGit = await lstat(join(root, ".git")).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  let bytes: Buffer;
  if (dedicatedWork && !localGit) {
    bytes = await withEmptyIndex(root, scratchParent, run);
  } else {
    try { bytes = await run([]); }
    catch (e) {
      signal.throwIfAborted();
      const error = e as { code?: number; stderr?: Buffer };
      if (localGit || error.code !== 128 || !error.stderr?.toString("utf8").includes("not a git repository"))
        throw new Error("sandbox_workspace_git_inventory");
      bytes = await withEmptyIndex(root, scratchParent, run);
    }
  }
  const files = new Set<string>(), directories = new Set<string>();
  const candidates = new Set(candidateDirectories);
  const names = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\0");
  if (names.length > workspaceLimits.entries + 1) throw new Error("sandbox_workspace_entry_limit");
  for (const name of names) {
    if (!name) continue;
    if (candidateDirectories) {
      const directory = name.slice(0, -1);
      if (name.endsWith("/") && candidates.has(directory)) directories.add(directory);
      continue;
    }
    const parts = name.split("/");
    if (parts.some(part => !part || part === "." || part === "..")) continue;
    if (exclusions.some(excluded => isWithin(excluded, join(root, name)))) continue;
    files.add(name);
    let parent = "";
    for (const component of parts.slice(0, -1)) {
      parent = parent ? parent + "/" + component : component;
      directories.add(parent);
    }
  }
  return { files, directories };
}
