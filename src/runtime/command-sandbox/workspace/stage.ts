import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { SandboxProjectIdentity } from "../request-authority.js";
import { capturedIdentity, sameDirectoryIdentity, workspaceLimits,
  type DirectoryRequest, type WorkspaceBaselineFile, type WorkspaceIdentity, type WorkspaceOmissions } from "./contracts.js";
import { checkStagedIgnores, gitWorkspaceInventory, workspaceIgnoreContext, type GitInventory } from "./git-inventory.js";
import { collectExclusions } from "./exclusions.js";
import { checkProjectSourceRoot, isWithin, omissionForName, protectedWorkspaceText, requiredProjectManifest } from "./policy.js";
import { createPosixStageReader, workspaceLinuxMount, type ReadInput } from "./posix-directory.js";
import { createWindowsStageReader } from "./windows-stage-reader.js";

export type StageWorkspaceRequest = Readonly<{
  sourceRoot: string; relativeCwd: string; scratchParent: string; stateDir: string; signal?: AbortSignal;
  /** Additional host-known active configuration/credential paths, including custom config locations. */
  protectedPaths?: readonly string[];
  trustedAgentWorkRoot?: string;
  selectedProject?: SandboxProjectIdentity;
}>;

function relativeCwdPath(value: string): string {
  if (!value || value === ".") return "";
  const normalized = value.split(sep).join("/");
  if (isAbsolute(value) || normalized.split("/").some(part => omissionForName(part))) {
    throw new Error("sandbox_workspace_cwd_unavailable");
  }
  return normalized;
}

async function protectedRoots(input: StageWorkspaceRequest): Promise<string[]> {
  const requested = [input.stateDir, ...(input.protectedPaths ?? [])];
  if (requested.length > 64 || requested.some(path => !isAbsolute(path))) throw new Error("sandbox_workspace_protected_paths");
  return Promise.all(requested.map(async path => {
    try { return await realpath(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return resolve(path);
    }
  }));
}

function retainedByInventory(inventory: GitInventory | undefined, path: string, directory: boolean, cwd: string): boolean {
  if (!inventory) return true;
  if (!directory) return inventory.files.has(path);
  return inventory.directories.has(path) || path === cwd || cwd.startsWith(path + "/");
}

/** All bytes in this result belong to the tool copy. Baselines stay with the trusted caller. */
export async function stageSandboxWorkspace(input: StageWorkspaceRequest) {
  const timeout = AbortSignal.timeout(workspaceLimits.durationMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  signal.throwIfAborted();
  if (!isAbsolute(input.sourceRoot) || !isAbsolute(input.scratchParent)) throw new Error("sandbox_workspace_paths");
  const [sourceRoot, scratchParent, protectedPaths] = await Promise.all([
    realpath(input.sourceRoot), realpath(input.scratchParent), protectedRoots(input),
  ]);
  const trustedAgentWorkRoot = input.trustedAgentWorkRoot ? await realpath(input.trustedAgentWorkRoot) : undefined;
  const selected = await lstat(input.sourceRoot, { bigint: true });
  const canonical = await lstat(sourceRoot, { bigint: true });
  if (!selected.isDirectory() || !canonical.isDirectory() || canonical.ino <= 0n ||
      !sameDirectoryIdentity(capturedIdentity(selected), capturedIdentity(canonical))) throw new Error("sandbox_workspace_root_changed");
  const rootIdentity = capturedIdentity(canonical);
  const {selectedProject} = input;
  const selectedPersonalProject = checkProjectSourceRoot(sourceRoot, {rootIdentity, trustedAgentWorkRoot, selectedProject});
  if (sourceRoot === await realpath(tmpdir()) || sourceRoot === scratchParent ||
      protectedPaths.some(path => isWithin(path, sourceRoot))) throw new Error("sandbox_workspace_protected_root");
  const relativeCwd = relativeCwdPath(input.relativeCwd);
  if (isWithin(sourceRoot, scratchParent)) protectedPaths.push(scratchParent);
  const linuxMount = await workspaceLinuxMount(sourceRoot, rootIdentity);
  const ignoreFingerprint = (await workspaceIgnoreContext(sourceRoot, sourceRoot === trustedAgentWorkRoot, signal)).stamp;
  const inventory = await gitWorkspaceInventory(sourceRoot, scratchParent, signal, protectedPaths, sourceRoot === trustedAgentWorkRoot);
  const directory = await mkdtemp(join(scratchParent, "sandbox-workspace-"));
  const dispose = () => rm(directory, { recursive: true, force: true });
  const exclusions = collectExclusions("input");
  const files = new Map<string, WorkspaceBaselineFile>();
  const directories = new Map<string, WorkspaceIdentity>([["", rootIdentity]]);

  let seen = 0, inputBytes = 0, fileCount = 0, includedBytes = 0;
  const omittedPaths = new Set<string>();
  // ls-files omits empty directories. Include admitted names in the ignore check.
  const emptyDirectories: string[] = [];
  const gitDirectories = async (names: string[]) => (await gitWorkspaceInventory(sourceRoot, scratchParent, signal,
    protectedPaths, sourceRoot === trustedAgentWorkRoot, names))?.directories;
  function omit(reason: keyof WorkspaceOmissions, path: string) {
    if (requiredProjectManifest(path)) throw new Error("sandbox_workspace_manifest_omitted");
    exclusions.add(reason, path);
    omittedPaths.add(path);
  }
  let reader: ReturnType<typeof createPosixStageReader> | undefined;
  try {
    reader = process.platform === "win32" ? createWindowsStageReader(signal) : createPosixStageReader(signal);
    const { packet } = reader;
    // Map iteration visits child directories as they are appended by their verified parent.
    for (const [relative, identity] of directories) {
      signal.throwIfAborted();
      const request: DirectoryRequest = { sourceRoot, relative, identity, rootIdentity, signal, linuxMount };
      const listing = await packet(request);
      if (!Array.isArray(listing.entries)) throw new Error("sandbox_workspace_inventory");
      seen += listing.entries.length;
      if (seen > workspaceLimits.entries) throw new Error("sandbox_workspace_entry_limit");
      let chunk: ReadInput[] = [], chunkBytes = 0;
      const emptyCandidates = new Map<string, WorkspaceIdentity>();
      async function copyChunk() {
        if (!chunk.length) return;
        const result = await packet(request, chunk);
        if (result.files?.length !== chunk.length) throw new Error("sandbox_workspace_incomplete");
        for (const [index, item] of result.files.entries()) {
          const expected = chunk[index];
          if (item.name !== expected.name) throw new Error("sandbox_workspace_incomplete");
          const path = relative ? relative + "/" + item.name : item.name;
          if (item.omission) { omit(item.omission, path); continue; }
          if (typeof item.data !== "string") throw new Error("sandbox_workspace_incomplete");
          const bytes = Buffer.from(item.data, "base64");
          if (bytes.length !== expected.identity.size) throw new Error("sandbox_workspace_changed");
          let text: string;
          try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
          catch { omit("binary", path); continue; }
          if (text.includes("\0")) { omit("binary", path); continue; }
          if (protectedWorkspaceText(text)) { omit("secretContent", path); continue; }
          signal.throwIfAborted();
          await writeFile(join(directory, path), bytes, { flag: "wx", mode: 0o600 });
          if (expected.identity.mode & 0o111) await chmod(join(directory, path), 0o700);
          files.set(path, { ...expected.identity, text, sha256: createHash("sha256").update(bytes).digest("hex") });
          includedBytes += bytes.length;
        }
        chunk = []; chunkBytes = 0;
      }
      for (const entry of listing.entries) {
        const path = relative ? relative + "/" + entry.name : entry.name;
        const nameReason = omissionForName(entry.name);
        if (nameReason) { omit(nameReason, path); continue; }
        if (protectedPaths.some(excluded => isWithin(excluded, join(sourceRoot, path)))) { omit("protectedPath", path); continue; }
        if (entry.kind === "special") { omit("special", path); continue; }
        if (entry.identity.device !== rootIdentity.device || entry.identity.inode === "0") { omit("special", path); continue; }
        if (!retainedByInventory(inventory, path, entry.kind === "directory", relativeCwd)) {
          // Git reports a tracked submodule as a file at the directory path.
          if (entry.kind === "directory" && !inventory?.files.has(path) && path.split("/").length <= workspaceLimits.depth)
            emptyCandidates.set(path, entry.identity);
          else omit("ignored", path);
          continue;
        }
        if (entry.name === ".gitignore" && !inventory) throw new Error("sandbox_workspace_ignore_unavailable");
        if (entry.kind === "directory") {
          if (path.split("/").length > workspaceLimits.depth) throw new Error("sandbox_workspace_depth_limit");
          if (directories.has(path)) throw new Error("sandbox_workspace_changed");
          await mkdir(join(directory, path), { mode: 0o700 });
          directories.set(path, entry.identity);
          continue;
        }
        if (entry.identity.links !== 1) { omit("linked", path); continue; }
        if (++fileCount > workspaceLimits.files) throw new Error("sandbox_workspace_file_limit");
        const size = entry.identity.size;
        const oversized = size > workspaceLimits.fileBytes;
        if (!Number.isSafeInteger(size) || size < 0) throw new Error("sandbox_workspace_file_limit");
        if (oversized) {
          if (!selectedProject) {
            exclusions.add("oversized", path);
            const exclusion = exclusions.details().find(entry => entry.reason === "oversized");
            throw Object.assign(new Error("sandbox_workspace_file_limit"), {exclusion});
          }
          omit("oversized", path);
          continue;
        }
        inputBytes += size;
        if (inputBytes > workspaceLimits.totalBytes) throw new Error("sandbox_workspace_byte_limit");
        if (chunkBytes + size > workspaceLimits.packetBytes || chunk.length >= 256) await copyChunk();
        chunk.push({ name: entry.name, identity: entry.identity }); chunkBytes += size;
      }
      await copyChunk();
      if (emptyCandidates.size) {
        const allowed = await gitDirectories([...emptyCandidates.keys()]);
        for (const [path, identity] of emptyCandidates) {
          if (!allowed?.has(path) || !(await packet({...request, relative: path, identity, directoriesOnly: true})).directoriesOnly) {
            omit("ignored", path);
            continue;
          }
          await mkdir(join(directory, path), {mode: 0o700});
          directories.set(path, identity);
          emptyDirectories.push(path + "/");
        }
      }
    }
    if (!directories.has(relativeCwd)) throw new Error("sandbox_workspace_cwd_unavailable");
    for (const [path, identity] of directories) {
      signal.throwIfAborted();
      const stat = await lstat(join(sourceRoot, path), { bigint: true });
      if (!stat.isDirectory() || !sameDirectoryIdentity(capturedIdentity(stat), identity)) throw new Error("sandbox_workspace_changed");
      if (!inventory) {
        const rules = await lstat(join(sourceRoot, path, ".gitignore")).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (rules) throw new Error("sandbox_workspace_ignore_unavailable");
      }
    }
    // Each reader already verified the bytes during the read. Recheck only
    // whether a copied path has since become excluded by the host's rules.
    const context = await workspaceIgnoreContext(sourceRoot, sourceRoot === trustedAgentWorkRoot, signal);
    if (context.stamp !== ignoreFingerprint) throw new Error("sandbox_workspace_changed");
    if (inventory) await checkStagedIgnores(sourceRoot, scratchParent, signal, context, [...files.keys(), ...emptyDirectories]);
    signal.throwIfAborted();
    return { directory, cwd: join(directory, relativeCwd), sourceRoot,
      baseline: { rootIdentity, files, directories, omittedPaths, ignoreFingerprint, protectedPaths: [...protectedPaths],
        trustedAgentWorkRoot, selectedProject: selectedPersonalProject },
      receipt: { includedFiles: files.size, includedBytes, omitted: exclusions.omitted, exclusions: exclusions.details() }, dispose };
  } catch (error) {
    await dispose();
    signal.throwIfAborted();
    if (error instanceof Error && /^sandbox_workspace_[a-z_]+$/u.test(error.message)) throw error;
    throw new Error("sandbox_workspace_staging_failed");
  } finally {
    await reader?.close();
  }
}
