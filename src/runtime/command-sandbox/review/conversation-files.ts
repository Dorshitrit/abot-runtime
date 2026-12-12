import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ToolFileOutputReceipt } from "../../../capabilities/file-output-presentation.js";
import { captureFileOutputRootId } from "../../capabilities/file-output-root-identity.js";
import { assertPrivateRuntimeAccess } from "../../local-host/private-access.js";
import { ensurePrivateRuntimeDirectory } from "../../local-host/private-directory.js";
import type { GuestChange } from "../bridge/changes.js";
import type { SandboxProjectIdentity } from "../request-authority.js";
import { digest } from "./contracts.js";
import { createPrivateFile, lockReviews, privateText, reviewRoot } from "./persistence.js";

export type SandboxConversationFile = {
  path: string; operation: "created" | "modified" | "deleted"; state: "applied" | "temporary" | "pending";
  rename?: {from: string; to: string};
  fileOutput?: ToolFileOutputReceipt; sha256?: string; fileVersion?: string;
};
export type SandboxFileManifest = {sessionId: string; requestId: string; files: SandboxConversationFile[]; changeSetId?: string;
  temporary: boolean; projectIdentity?: SandboxProjectIdentity};
const identifier = /^[a-f0-9]{64}$/u;
const maxManifestBytes = 2 * 1024 * 1024;
const maxFilesPerSession = 256, maxBytesPerSession = 16 * 1024 * 1024;

async function manifestDirectory(root: string, sessionId: string, create: boolean) {
  const directory = join(root, "session-" + digest(sessionId));
  if (create) await ensurePrivateRuntimeDirectory(directory);
  if (await realpath(directory) !== directory) throw new Error("sandbox_file_receipt_unavailable");
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("sandbox_file_receipt_unavailable");
  await assertPrivateRuntimeAccess(directory, info, "sandbox_file_receipt_unavailable");
  return directory;
}

/** Retain only the paths changed by this command. The review store owns all exported contents. */
export async function saveConversationFiles(stateDir: string, sessionId: string, requestId: string,
  changes: readonly GuestChange[], previous: ReadonlyMap<string, unknown>, temporary: boolean,
  project?: SandboxProjectIdentity, changeSetId?: string, appliedPaths?: ReadonlySet<string>, fileVersions?: ReadonlyMap<string,string>, assertSessionLive?: () => Promise<void>) {
  let rootId: string | undefined;
  if (project && appliedPaths?.size) {
    try { rootId = captureFileOutputRootId("agent_work", project.directory, project); }
    catch { /* File was committed; opening the current host file requires verified root identity. */ }
  }
  const renames = new Map<string, {from: string; to: string}>();
  for (const change of changes) {
    if (!change.renamedFrom) continue;
    const rename = {from: change.renamedFrom, to: change.path};
    renames.set(rename.from, rename);
    renames.set(rename.to, rename);
  }
  const files = changes.map((change): SandboxConversationFile => {
    const operation = change.after === null ? "deleted" : previous.has(change.path) ? "modified" : "created";
    const applied = appliedPaths?.has(change.path) === true;
    const fileOutput = applied && rootId && operation !== "deleted" ? {
      version: 1 as const, location: "agent_work" as const, rootId, relativePath: change.path, logicalPath: change.path,
      operation: operation === "created" ? "created" as const : "updated" as const,
    } : undefined;
    return {path: change.path, operation, state: applied ? "applied" : temporary ? "temporary" : "pending",
      ...(renames.has(change.path) ? {rename: renames.get(change.path)} : {}),
      ...(fileOutput ? {fileOutput} : {}), ...(change.after !== null && (applied || temporary) ? {sha256: digest(change.after)} : {}),
      ...(fileVersions?.has(change.path) ? {fileVersion: fileVersions.get(change.path)} : {})};
  });
  const manifest: SandboxFileManifest = {sessionId, requestId, temporary, files, ...(changeSetId ? {changeSetId} : {}),
    ...(!rootId && project && appliedPaths?.size ? {projectIdentity: project} : {})};
  const text = JSON.stringify(manifest), id = digest(text), bytes = Buffer.byteLength(text);
  if (bytes > maxManifestBytes) throw new Error("sandbox_file_receipt_limit");
  const root = await reviewRoot(stateDir, true);
  await lockReviews(root, async () => {
    await assertSessionLive?.();
    const directory = await manifestDirectory(root, sessionId, true);
    const ids = (await readdir(directory)).filter(name => identifier.test(name));
    if (ids.includes(id) && await privateText(join(directory, id), maxManifestBytes) === text) return;
    const retained = await Promise.all(ids.map(async name => ({name, info: await lstat(join(directory, name))})));
    retained.sort((a,b) => a.info.mtimeMs - b.info.mtimeMs);
    let total = retained.reduce((sum, file) => sum + file.info.size, bytes);
    while (retained.length >= maxFilesPerSession || total > maxBytesPerSession) {
      const oldest = retained.shift()!;
      await rm(join(directory, oldest.name));
      total -= oldest.info.size;
    }
    await createPrivateFile(join(directory, id), text);
  });
  return id;
}

export async function readConversationFiles(stateDir: string, sessionId: string, requestId: string, id: string) {
  if (!identifier.test(id)) return;
  const directory = await manifestDirectory(await reviewRoot(stateDir), sessionId, false);
  const text = await privateText(join(directory, id), maxManifestBytes);
  if (digest(text) !== id) return;
  const manifest = JSON.parse(text) as SandboxFileManifest;
  if (manifest.requestId !== requestId || manifest.sessionId !== sessionId || !Array.isArray(manifest.files)) return;
  return manifest;
}

export async function discardConversationFiles(reviewDirectory: string, sessionId: string) {
  await rm(join(reviewDirectory, "session-" + digest(sessionId)), {force: true, recursive: true});
}
