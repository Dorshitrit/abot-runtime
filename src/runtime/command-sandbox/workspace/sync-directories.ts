import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/task.js";
import { WINDOWS_FILESYSTEM_AUTHORITY } from "../../../shared/windows-file-io/authority-script.js";
import { WINDOWS_FILESYSTEM_NATIVE } from "../../../shared/windows-file-io/native-script.js";
import { relativeName } from "../bridge/changes.js";
import { verifyDirectory } from "../review/contracts.js";
import { createReviewDirectory } from "../review/create-parent.js";
import type { WorkspaceBaseline, WorkspaceIdentity } from "./contracts.js";
import { checkProjectSourceRoot, isWithin } from "./policy.js";
import { runWindowsFileTask } from "./windows-directory.js";

type DirectoryChanges = {created: readonly string[]; removed: readonly string[]};
type Removal = {rootPath: string; rootIdentity: WorkspaceIdentity; relativePath: string;
  parentPath: string; parent: WorkspaceIdentity; child: WorkspaceIdentity; name: string};

// The worker's cwd is pinned to descriptor 3. Never resolve the deletion through an absolute pathname.
function removeEmptyChild(input: Removal) {
  const fs = require("node:fs") as typeof import("node:fs");
  function check(stat: import("node:fs").BigIntStats, expected: WorkspaceIdentity) {
    if (!stat.isDirectory() || String(stat.dev) !== expected.device || String(stat.ino) !== expected.inode ||
        String(stat.birthtimeNs) !== expected.birthtimeNs) throw new Error("sandbox_review_source_changed");
  }
  check(fs.fstatSync(3, {bigint: true}), input.parent);
  check(fs.lstatSync(input.rootPath, {bigint: true}), input.rootIdentity);
  if (fs.realpathSync.native(".") !== input.parentPath || fs.realpathSync.native(input.parentPath) !== input.parentPath)
    throw new Error("sandbox_review_source_changed");
  check(fs.lstatSync(input.name, {bigint: true}), input.child);
  fs.rmdirSync(input.name);
}

// FileDispositionInformation on the verified directory handle fails if it still has children.
const windowsRemoval = [WINDOWS_FILESYSTEM_NATIVE, WINDOWS_FILESYSTEM_AUTHORITY, String.raw`
public static partial class AbotFilesystem {
  public static string Stage(string input) {
    var request=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(input);
    var parts=Components(request);
    using(var chain=new DirectoryChain(request)) {
      chain.Walk(parts,parts.Length-1,false);
      if(!MatchesIdentity(Identity(chain.Current),(Dictionary<string,object>)request["parent"]))
        throw new FsFault("filesystem_path_changed");
      using(var child=OpenHandle(chain.Current,parts.Last(),true,1,0x80010000,3)) {
        string path=Path.Combine(Text(request,"parentPath"),parts.Last());
        if(!FinalPath(child).Equals(path,StringComparison.Ordinal) ||
           !MatchesIdentity(Identity(child),(Dictionary<string,object>)request["child"]))
          throw new FsFault("filesystem_path_changed");
        IntPtr disposition=Marshal.AllocHGlobal(1);
        try {
          Marshal.WriteByte(disposition,1);
          IoStatus status;
          CheckNt(NtSetInformationFile(child,out status,disposition,1,13));
        } finally { Marshal.FreeHGlobal(disposition); }
      }
    }
    return "true";
  }
}`].join("\n");

async function removeEmptyDirectory(input: Removal, signal: AbortSignal) {
  if (process.platform === "win32") {
    const removed = await runWindowsFileTask<boolean>(windowsRemoval, JSON.stringify(input), signal);
    if (!removed) throw new Error("sandbox_review_windows_remove");
    return;
  }
  const fd = await open(input.parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await runDirectoryAuthorityTask({directoryPath: input.parentPath, directoryFd: fd.fd, task: removeEmptyChild, input, signal});
  } finally { await fd.close(); }
}

const key = (path: string) => path.normalize("NFC").toLowerCase();

/** Validate the whole set before creating any prefix. Existing and newly created names must agree on spelling. */
function directoryPlan(root: string, baseline: WorkspaceBaseline, changes: DirectoryChanges, created: Map<string, WorkspaceIdentity>) {
  const known = new Map([...baseline.directories.keys(), ...created.keys()].map(path => [key(path), path]));
  const blocked = new Set([...baseline.files.keys(), ...(baseline.omittedPaths ?? [])].map(key));
  const additions = new Set<string>();
  const additionsRequested = new Set(changes.created);
  const paths = [...additionsRequested, ...changes.removed];
  if (new Set(paths).size !== paths.length) throw new Error("sandbox_review_path");
  for (const path of paths) {
    if (!relativeName(path)) throw new Error("sandbox_review_path");
    const target = key(join(root, path));
    if (baseline.protectedPaths?.some(excluded => isWithin(key(excluded), target))) throw new Error("sandbox_review_path");
    let prefix = "";
    for (const part of path.split("/")) {
      prefix = prefix ? prefix + "/" + part : part;
      const folded = key(prefix);
      if (blocked.has(folded)) throw new Error("sandbox_review_omitted_path");
      if (known.has(folded) && known.get(folded) !== prefix) throw new Error("sandbox_review_path");
      if (!known.has(folded)) additions.add(prefix);
      known.set(folded, prefix);
    }
  }
  for (const path of additionsRequested) {
    if (!additions.has(path)) throw new Error("sandbox_review_path");
  }
  for (const path of changes.removed) {
    if (!baseline.directories.has(path)) throw new Error("sandbox_review_path");
  }
  return [...additions, ...[...changes.removed].sort((a, b) => b.length - a.length)];
}

export async function syncDirectories(sourceRoot: string, baseline: WorkspaceBaseline, directories: DirectoryChanges,
  allowed: (path: string) => Promise<boolean>, signal: AbortSignal, createdParents: Map<string, WorkspaceIdentity>): Promise<boolean> {
  checkProjectSourceRoot(sourceRoot, baseline);
  const {rootIdentity} = baseline;
  let changed = false;
  for (const path of directoryPlan(sourceRoot, baseline, directories, createdParents)) {
    signal.throwIfAborted();
    const name = basename(path);
    const relative = path.slice(0, -name.length - 1);
    const parent = baseline.directories.get(relative) ?? createdParents.get(relative);
    if (!parent) throw new Error("sandbox_review_source_changed");
    const parentPath = dirname(join(sourceRoot, path));
    await verifyDirectory(sourceRoot, rootIdentity);
    await verifyDirectory(parentPath, parent);
    if (!await allowed(path + "/")) throw new Error("sandbox_review_ignored");
    const child = baseline.directories.get(path);
    if (child) {
      await removeEmptyDirectory({rootPath: sourceRoot, rootIdentity, relativePath: path, parentPath, parent, child, name}, signal);
    } else {
      createdParents.set(path, await createReviewDirectory(sourceRoot, rootIdentity, parentPath, parent, name, signal));
    }
    changed = true;
  }
  return changed;
}
