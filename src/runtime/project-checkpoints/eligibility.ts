import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readObservedRegularFile } from "../../plugin-sdk/files.js";
import { fileStatVersion } from "../../shared/file-stat-version.js";
import type { SessionProject } from "../../sessions/project-binding.js";
import { readProjectFileState } from "../../shared/project-files/file-state.js";
import { createProjectGitRead, requireGitRead, type GitRead } from "../../shared/project-files/git-process.js";
import { isProjectRelativePath } from "../../shared/project-files/relative-path.js";
import { isAgentWorkSource } from "../command-sandbox/agent-work-source.js";
import { capturedIdentity, type WorkspaceIdentity } from "../command-sandbox/workspace/contracts.js";
import { withReviewIgnore } from "../command-sandbox/review/ignore.js";
import { systemGit, workspaceIgnoreContext } from "../command-sandbox/workspace/git-inventory.js";
import { checkProjectSourceRoot, isWithin, omissionForName, protectedWorkspaceText } from "../command-sandbox/workspace/policy.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { DEFAULT_AGENT_WORK_DIR } from "../config/layout.js";
import { checkpointInventory, hasUnsupportedGitAncestor } from "./inventory.js";
import { checkpointGitPathAllowed } from "./path-modes.js";
import { checkpointLimits, type CheckpointTarget } from "./contracts.js";

export async function requireRegisteredProject({project, runtimeDir}: Pick<CheckpointTarget, "project" | "runtimeDir">) {
  const records = await runtimeProjectRepository(runtimeDir).list();
  if (!records.some(record => record.id === project.id && record.directory === project.directory)) throw new Error("project_checkpoint_unregistered");
}

async function canonicalEvenIfMissing(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(await canonicalEvenIfMissing(dirname(path)), basename(path));
  }
}

export async function canonicalCheckpointProtectedPaths(runtimeDir: string, paths: readonly string[] = []): Promise<string[]> {
  const lexical = [runtimeDir, ...paths].map(path => resolve(path));
  return [...new Set([...lexical, ...await Promise.all(lexical.map(canonicalEvenIfMissing))])];
}

/** A work folder inside runtime state is only admitted under its dedicated subdirectory. */
function protectedRoots(target: CheckpointTarget) {
  const runtime = resolve(target.runtimeDir);
  const configured = target.protectedPaths ?? [];
  if (target.workFolder && isWithin(join(runtime, DEFAULT_AGENT_WORK_DIR), target.project.directory))
    return configured.filter(root => resolve(root) !== runtime);
  return [runtime, ...configured];
}

export function checkpointPathAllowed(target: CheckpointTarget, path: string): boolean {
  if (!isProjectRelativePath(path) || path.split("/").some(part => omissionForName(part))) return false;
  const absolute = resolve(target.project.directory, path);
  return !protectedRoots(target).some(root => isWithin(resolve(root), absolute));
}

export async function checkpointRootIdentity(project: SessionProject, runtimeDir: string, protectedPaths: readonly string[] = []): Promise<string> {
  return checkpointTargetIdentity({project, runtimeDir, protectedPaths});
}

export async function checkpointTargetIdentity(target: CheckpointTarget): Promise<string> {
  const {project, workFolder} = target;
  const directory = await realpath(project.directory);
  if (directory !== project.directory || !isAbsolute(directory)) throw new Error("project_checkpoint_root_changed");
  if (protectedRoots(target).some(path => isWithin(resolve(path), directory))) throw new Error("project_checkpoint_protected_root");
  if (workFolder && (!isAgentWorkSource(workFolder) || project.id !== workFolder.id || directory !== workFolder.directory))
    throw new Error("project_checkpoint_root_changed");
  if (workFolder && isWithin(directory, await realpath(target.runtimeDir))) throw new Error("project_checkpoint_protected_root");
  const stat = await lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.ino <= 0n) throw new Error("project_checkpoint_root_changed");
  const rootIdentity = capturedIdentity(stat);
  const selectedProject = workFolder ?? { ...rootIdentity, id: project.id, directory };
  checkProjectSourceRoot(directory, {rootIdentity, selectedProject, trustedAgentWorkRoot: workFolder?.directory});
  return JSON.stringify([directory, rootIdentity.device, rootIdentity.inode, rootIdentity.birthtimeNs]);
}

export async function checkpointGit(target: CheckpointTarget): Promise<GitRead | null> {
  const executable = await systemGit();
  if (!executable) {
    if ((await workspaceIgnoreContext(target.project.directory, false, target.signal)).standalone) return null;
    throw new Error("project_checkpoint_git_unavailable");
  }
  const git = createProjectGitRead(executable, target.project.directory, target.signal);
  const result = await git(["rev-parse", "--show-toplevel"]);
  if (result.code === 128 && result.stderr.includes("not a git repository")) return null;
  const root = await realpath(requireGitRead(result).toString("utf8").replace(/\r?\n$/u, ""));
  if (!isWithin(root, target.project.directory)) throw new Error("project_checkpoint_git_scope");
  return git;
}

export async function ignoredCheckpointPaths(git: GitRead, paths: readonly string[]): Promise<Set<string>> {
  const ignored = new Set<string>();
  const batches = paths.length ? [paths] : [];
  let remainingQueries = 32;
  while (batches.length) {
    const batch = batches.pop()!;
    if (remainingQueries === 0) { batch.forEach(path => ignored.add(path)); continue; }
    remainingQueries--;
    const encoded = Buffer.from(batch.map(path => "./" + path + "\0").join(""));
    const result = await git(["--no-literal-pathspecs", "check-ignore", "--no-index", "-z", "--stdin"], {input: encoded});
    if (result.code === 1) continue;
    // Git aborts the batch at an unsafe ancestor. Isolate it while bounding retries;
    // paths whose eligibility could not be established are omitted.
    if (result.code === 128 && /is beyond a symbolic link|is in submodule/u.test(result.stderr)) {
      if (batch.length === 1) { ignored.add(batch[0]!); continue; }
      const half = Math.ceil(batch.length / 2);
      batches.push(batch.slice(half), batch.slice(0, half));
      continue;
    }
    const names = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(requireGitRead(result)).split("\0").filter(Boolean);
    if (names.some(path => !path.startsWith("./"))) throw new Error("project_checkpoint_git_scope");
    names.forEach(path => ignored.add(path.slice(2)));
  }
  return ignored;
}

type WorktreeFile =
  | {kind: "file"; path: string; bytes: Buffer; sha256: string; mode: number; version: string; identity: WorkspaceIdentity}
  | {kind: "missing"; path: string; version: "missing"}
  | {kind: "skipped"};

async function hasNestedRepository(root: string, path: string): Promise<boolean> {
  for (let directory = dirname(join(root, path)); directory !== root; directory = dirname(directory)) {
    try { await lstat(join(directory, ".git")); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}

function containsProtectedCheckpointContent(bytes: Buffer): boolean {
  if (protectedWorkspaceText(bytes.toString("utf8"))) return true;
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return protectedWorkspaceText(new TextDecoder("utf-16le").decode(bytes));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return protectedWorkspaceText(new TextDecoder("utf-16be").decode(bytes));
  return false;
}

/** Caller has evaluated Git's ignore policy for this exact name. */
export async function readEligibleCheckpointFile(target: CheckpointTarget, path: string, remaining: number = checkpointLimits.fileBytes): Promise<WorktreeFile> {
  if (!checkpointPathAllowed(target, path)) return {kind: "skipped"};
  const root = target.project.directory;
  const rootDevice = (await lstat(root, {bigint: true})).dev;
  const before = await readProjectFileState(root, path, rootDevice);
  if (before.kind === "unsupported" || before.size > remaining) return {kind: "skipped"};
  if (await hasNestedRepository(root, path)) return {kind: "skipped"};
  if (before.kind === "missing") return {kind: "missing", path, version: "missing"};
  const absolute = join(root, path);
  const info = await lstat(absolute, {bigint: true});
  if (info.nlink !== 1n || !info.isFile() || (info.mode & 0o7000n) !== 0n || fileStatVersion(info) !== before.version) return {kind: "skipped"};
  const read = await readObservedRegularFile(absolute, {rootPath: root, maxBytes: Math.min(remaining, checkpointLimits.fileBytes), signal: target.signal},
    opened => fileStatVersion(opened) === before.version);
  if (!read.ok || containsProtectedCheckpointContent(read.bytes)) return {kind: "skipped"};
  const after = await readProjectFileState(root, path, rootDevice);
  if (before.version !== after.version || after.kind !== "file") return {kind: "skipped"};
  return {kind: "file", path, bytes: read.bytes, sha256: createHash("sha256").update(read.bytes).digest("hex"),
    mode: Number(info.mode & 0o777n), version: after.version, identity: capturedIdentity(info)};
}

export async function prepareCheckpointFileReads(target: CheckpointTarget, paths: readonly string[]) {
  const identity = await checkpointTargetIdentity(target);
  const dedicated = Boolean(target.workFolder);
  const workContext = dedicated ? await workspaceIgnoreContext(target.project.directory, true, target.signal) : undefined;
  const git = workContext?.standalone ? null : await checkpointGit(target);
  if (!git) {
    const { standalone, stamp } = workContext ?? await workspaceIgnoreContext(target.project.directory, false, target.signal);
    return async (path: string): Promise<WorktreeFile> => {
      if (!standalone || !stamp || !paths.includes(path) || !checkpointPathAllowed(target, path)) return {kind: "skipped"};
      return withReviewIgnore(target.project.directory, target.runtimeDir, dedicated, async allowed => {
        if (!await allowed(path)) return {kind: "skipped"};
        const file = await readEligibleCheckpointFile(target, path);
        if (!await allowed(path) || identity !== await checkpointTargetIdentity(target))
          return {kind: "skipped"};
        return file;
      }, target.signal, stamp);
    };
  }
  let candidates = paths.filter(path => checkpointPathAllowed(target, path));
  if (candidates.length === 1) {
    if (!await checkpointGitPathAllowed(git, candidates[0]!)) candidates = [];
  } else if (candidates.length) {
    const {metadata} = await checkpointInventory(git, target.project.directory);
    candidates = candidates.filter(path => !hasUnsupportedGitAncestor(metadata, path));
  }
  const ignored = await ignoredCheckpointPaths(git, candidates);
  const eligible = new Set(candidates.filter(path => !ignored.has(path)));
  return async (path: string): Promise<WorktreeFile> => {
    if (!eligible.has(path)) return {kind: "skipped"};
    const file = await readEligibleCheckpointFile(target, path);
    if (identity !== await checkpointTargetIdentity(target)) return {kind: "skipped"};
    if ((await ignoredCheckpointPaths(git, [path])).has(path)) return {kind: "skipped"};
    return file;
  };
}

export async function readCheckpointWorktreeFile(target: CheckpointTarget, path: string): Promise<WorktreeFile> {
  const read = await prepareCheckpointFileReads(target, [path]);
  return read(path);
}
