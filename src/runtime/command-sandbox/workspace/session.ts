import { discardConversationFiles } from "../review/conversation-files.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { relativeName, type GuestChange } from "../bridge/changes.js";
import { digest } from "../review/contracts.js";
import { lockReviews, readProposal, readSummary, removeProposal, reviewRoot, storedIds, writeLockedProposal,
  type SessionFile, type SessionSnapshot } from "../review/persistence.js";
import { workspaceLimits } from "./contracts.js";
import { protectedWorkspaceText } from "./policy.js";

async function sessionSnapshots(root: string, sessionKey: string) {
  const summaries = await Promise.all((await storedIds(root)).map(id => readSummary(root, id)));
  return summaries.filter(item => item.sessionKey === sessionKey).sort((a, b) => b.revision! - a.revision!);
}

async function readSession(root: string, id: string | undefined, sessionKey: string) {
  if (!id) return new Map<string, SessionFile>();
  const snapshot = await readProposal(root, id);
  if (!("sessionKey" in snapshot) || snapshot.sessionKey !== sessionKey || snapshot.sourceRoot !== "")
    throw new Error("sandbox_session_unavailable");
  return new Map(snapshot.files.map(file => [file.path, file]));
}

/** A later command replaces the private snapshot. Only recorded, byte-identical files remain readable. */
export async function readRetainedSessionFiles(stateDir: string, sessionId: string,
  requested: ReadonlyMap<string, {sha256: string; version: string}>) {
  const key = digest("sandbox-session\0" + sessionId);
  const root = await reviewRoot(stateDir);
  return lockReviews(root, async () => {
    const [latest] = await sessionSnapshots(root, key);
    const current = await readSession(root, latest?.id, key);
    const files = new Map<string, string>();
    for (const [path, expected] of requested) {
      const file = current.get(path);
      if (file?.fileVersion === expected.version && typeof file.after === "string" && digest(file.after) === expected.sha256)
        files.set(path, file.after);
    }
    return files;
  });
}

/** These files are serialized data. A projectless command never names or opens a host source directory. */
export async function prepareSessionWorkspace(stateDir: string, scratch: string, sessionId: string | undefined, cwd: string,
  assertSessionLive?: () => Promise<void>) {
  const sessionKey = digest("sandbox-session\0" + (sessionId ?? randomUUID()));
  const root = await reviewRoot(stateDir, true);
  const initial = await lockReviews(root, async () => {
    const [latest] = await sessionSnapshots(root, sessionKey);
    await assertSessionLive?.();
    return {files: await readSession(root, latest?.id, sessionKey), id: latest?.id};
  });
  const directories = new Map<string, undefined>([["", undefined]]);
  const files = new Map<string, { text: string; mode: number }>();
  for (const file of initial.files.values()) {
    if (file.after === null) throw new Error("sandbox_session_unavailable");
    files.set(file.path, {text: file.after, mode: file.executable ? 0o700 : 0o600});
    let parent = "";
    for (const part of file.path.split("/").slice(0, -1)) {
      parent = parent ? parent + "/" + part : part;
      directories.set(parent, undefined);
    }
  }
  if (cwd !== "." && (!relativeName(cwd) || !directories.has(cwd))) throw new Error("sandbox_workspace_cwd_unavailable");

  async function save(changes: readonly GuestChange[], signal: AbortSignal) {
    return lockReviews(root, async () => {
      signal.throwIfAborted();
      const history = await sessionSnapshots(root, sessionKey);
      if (initial.id && !history.length) throw new Error("sandbox_session_changed");
      await assertSessionLive?.();
      const current = await readSession(root, history[0]?.id, sessionKey);
      const touched = new Set<string>();
      const fileVersions = new Map<string, string>();
      for (const change of changes) {
        if (!relativeName(change.path) || typeof change.executable !== "boolean" || touched.has(change.path))
          throw new Error("sandbox_review_path");
        touched.add(change.path);
        const old = initial.files.get(change.path), live = current.get(change.path);
        if (old?.after !== live?.after || old?.executable !== live?.executable) throw new Error("sandbox_session_changed");
        if (change.after === null) {
          if (!old) throw new Error("sandbox_review_baseline");
          current.delete(change.path);
        } else {
          if (typeof change.after !== "string" || change.after.includes("\0") || protectedWorkspaceText(change.after) ||
              Buffer.byteLength(change.after) > workspaceLimits.fileBytes || Buffer.from(change.after).toString("utf8") !== change.after)
            throw new Error("sandbox_review_content");
          const fileVersion = randomUUID();
          fileVersions.set(change.path, fileVersion);
          current.set(change.path, {...change, before: null, original: null, parent: null, fileVersion});
        }
      }
      // The export store uses portable filenames across all three hosts.
      const names = new Map<string, string>();
      for (const path of current.keys()) {
        let prefix = "";
        for (const part of path.split("/")) {
          prefix = prefix ? prefix + "/" + part : part;
          const key = prefix.normalize("NFC").toLowerCase();
          if ((names.has(key) && names.get(key) !== prefix) || (prefix !== path && current.has(prefix)))
            throw new Error("sandbox_review_path");
          names.set(key, prefix);
        }
      }
      if (current.size > 128) throw new Error("sandbox_review_limit");
      if (!current.size) {
        for (const entry of history) await removeProposal(root, entry.id);
        return {};
      }
      const snapshot: SessionSnapshot = {version: 1, nonce: randomUUID(), createdAt: new Date().toISOString(),
        sourceRoot: "", sessionKey, revision: (history[0]?.revision ?? 0) + 1, files: [...current.values()]};
      signal.throwIfAborted();
      const changeSetId = await writeLockedProposal(root, snapshot, history.map(item => item.id));
      return {changeSetId, fileVersions};
    });
  }
  return {workspace: {directory: join(scratch, "work"), baseline: {directories, files}},
    excludedInputs: 0, exclusions: [], relativeCwd: cwd, save};
}

export async function discardSandboxSessionFiles(runtimeDirectory: string, sessionId: string) {
  let root: string;
  try { root = await reviewRoot(join(runtimeDirectory, "command-sandbox")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  await lockReviews(root, async () => {
    await discardConversationFiles(root, sessionId);
    for (const entry of await sessionSnapshots(root, digest("sandbox-session\0" + sessionId)))
      await removeProposal(root, entry.id);
  });
}
