import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { captureAgentWorkSource } from "../command-sandbox/agent-work-source.js";
import { capturedIdentity, type WorkspaceBaselineFile } from "../command-sandbox/workspace/contracts.js";
import { checkpointLimits } from "../project-checkpoints/contracts.js";
import { readCheckpointWorktreeFile } from "../project-checkpoints/eligibility.js";
import { checkpointId, listProjectCheckpoints, readProjectCheckpoint, workFolderStore } from "../project-checkpoints/store.js";
import {
  deleteSessionWorkFolderCheckpoints, listWorkFolderCheckpoints, pruneWorkFolderCheckpoints,
  readWorkFolderCheckpoint, saveWorkFolderCheckpoint, workFolderRootIdentity, workFolderTarget,
} from "../project-checkpoints/work-folder.js";

async function fixture(dedicated = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "abot-work-folder-checkpoint-")));
  onTestFinished(() => rm(home, {recursive: true, force: true}));
  const runtimeDir = join(home, ".runtime", "dev");
  const directory = dedicated ? join(runtimeDir, "agent-work") : join(home, "work");
  await mkdir(runtimeDir, {recursive: true});
  await mkdir(directory);
  const source = (await captureAgentWorkSource(directory))!;
  const target = workFolderTarget(runtimeDir, source, [runtimeDir]);
  const sessionId = "first";
  const originals = new Map<string, WorkspaceBaselineFile>();
  const input = {source, runtimeDir, originals, sessionId, requestId: "request"};
  async function stage(path: string, text: string) {
    const file = join(directory, path);
    await writeFile(file, text);
    const identity = capturedIdentity(await lstat(file, {bigint: true}));
    originals.set(path, {...identity, text, sha256: createHash("sha256").update(text).digest("hex")});
  }
  const list = () => listWorkFolderCheckpoints(target, sessionId);
  const read = (id: string) => readWorkFolderCheckpoint(target, sessionId, id);
  const store = join(runtimeDir, "work-folder-checkpoints");
  return {input, directory, target, runtimeDir, store, stage, list, read};
}

it("retains all 33 originals as one point and keeps subsequent captures from the same request", async () => {
  const f = await fixture(true);
  const names = Array.from({length: 33}, (_, i) => i + ".txt");
  await Promise.all(names.map(path => f.stage(path, path + "\r\n")));
  const first = await saveWorkFolderCheckpoint(f.input);
  expect(first).toMatchObject({status: "complete", fileCount: names.length, skipped: 0});
  expect(await f.list()).toEqual([first]);
  const captured = await f.read(first.id);
  for (const file of captured.files) {
    expect(file).toMatchObject({kind: "file", bytes: Buffer.from(file.path + "\r\n").toString("base64")});
  }
  f.input.originals.clear();
  await f.stage(names[0], "updated");
  const later = await saveWorkFolderCheckpoint(f.input);
  expect(later.id).not.toBe(first.id);
  expect(await f.read(first.id)).toEqual(captured);
  expect((await f.read(later.id)).files[0]).toMatchObject({bytes: Buffer.from("updated").toString("base64")});
  await rm(join(f.directory, names[0]));
  expect(await readCheckpointWorktreeFile(f.target, names[0])).toMatchObject({kind: "missing"});
  if (process.platform !== "win32") {
    expect((await lstat(f.store)).mode & 0o077).toBe(0);
    expect((await lstat(join(f.store, first.id, "point.json"))).mode & 0o077).toBe(0);
  }
});

it("isolates project, session and physical folder ownership and removes just the deleted session", async () => {
  const f = await fixture();
  await f.stage("note.txt", "original");
  const first = await saveWorkFolderCheckpoint(f.input);
  const second = await saveWorkFolderCheckpoint({...f.input, sessionId: "second"});
  await expect(f.read(second.id)).rejects.toThrow("project_checkpoint_unavailable");
  expect(await listProjectCheckpoints(f.runtimeDir, f.target.project, f.input.sessionId)).toEqual([]);
  await expect(readProjectCheckpoint(f.runtimeDir, f.target.project, f.input.sessionId, first.id)).rejects.toThrow();
  await deleteSessionWorkFolderCheckpoints(f.runtimeDir, f.input.sessionId);
  await expect(lstat(join(f.store, first.id))).rejects.toMatchObject({code: "ENOENT"});
  expect(await listWorkFolderCheckpoints(f.target, "second")).toEqual([second]);
  await rename(f.directory, f.directory + "-old");
  await mkdir(f.directory);
  await expect(listWorkFolderCheckpoints(f.target, "second")).rejects.toThrow();
  const replacement = workFolderTarget(f.runtimeDir, (await captureAgentWorkSource(f.directory))!);
  expect(await listWorkFolderCheckpoints(replacement, "second")).toEqual([]);
});

it("rejects the whole batch when an original changed, is absent, ignored or protected", async () => {
  const f = await fixture();
  await f.stage("a", "one");
  await f.stage("b", "two");
  const b = join(f.directory, "b");
  await expect(saveWorkFolderCheckpoint({...f.input, protectedPaths: [b]})).rejects.toThrow();
  await writeFile(join(f.directory, ".gitignore"), "b\n");
  await expect(saveWorkFolderCheckpoint(f.input)).rejects.toThrow();
  await rm(join(f.directory, ".gitignore"));
  await expect(saveWorkFolderCheckpoint({...f.input, assertSessionLive: async () => { throw new Error("deleted"); }}))
    .rejects.toThrow("deleted");
  await expect(saveWorkFolderCheckpoint({...f.input, assertSessionLive: () => writeFile(b, "updated")}))
    .rejects.toThrow("project_checkpoint_file_changed");
  await expect(saveWorkFolderCheckpoint(f.input)).rejects.toThrow("project_checkpoint_file_changed");
  await rm(b);
  await expect(saveWorkFolderCheckpoint(f.input)).rejects.toThrow("project_checkpoint_file_unavailable");
  expect(await f.list()).toEqual([]);
});

it("keeps runtime state outside the work folder and refuses a substituted project identity", async () => {
  const f = await fixture();
  const nestedRuntime = join(f.directory, "state");
  await mkdir(nestedRuntime);
  await expect(workFolderRootIdentity(workFolderTarget(nestedRuntime, f.input.source)))
    .rejects.toThrow("project_checkpoint_protected_root");
  expect(() => workFolderTarget(f.runtimeDir, {...f.input.source, source: undefined})).toThrow("project_checkpoint_root_changed");
  const privatePath = join(f.runtimeDir, "agent-work", "private");
  await mkdir(privatePath, {recursive: true});
  const source = (await captureAgentWorkSource(privatePath))!;
  await expect(workFolderRootIdentity(workFolderTarget(f.runtimeDir, source, [privatePath])))
    .rejects.toThrow("project_checkpoint_protected_root");
});

it("rejects an oversized original, a batch over the byte limit and private store failure", async () => {
  const f = await fixture();
  const full = "a".repeat(checkpointLimits.fileBytes);
  await f.stage("large", full + "x");
  await expect(saveWorkFolderCheckpoint(f.input)).rejects.toThrow("project_checkpoint_file_unavailable");
  await f.stage("large", full);
  const originals = new Map(f.input.originals);
  for (let i = 0; i < checkpointLimits.pointBytes / checkpointLimits.fileBytes; i++)
    originals.set(String(i), originals.get("large")!);
  await expect(saveWorkFolderCheckpoint({...f.input, originals})).rejects.toThrow("project_checkpoint_limit");
  await writeFile(f.store, "store unavailable");
  await expect(saveWorkFolderCheckpoint(f.input)).rejects.toThrow();
});

it.each(["prune", "list", "read"])("expires bytes at seven days on %s without creating an unused store", async operation => {
  const f = await fixture();
  expect(await pruneWorkFolderCheckpoints(f.runtimeDir)).toBeUndefined();
  await expect(lstat(f.store)).rejects.toMatchObject({code: "ENOENT"});
  await f.stage("note", "saved");
  const first = await saveWorkFolderCheckpoint(f.input);
  const expiry = Date.parse(first.createdAt) + 7 * 24 * 60 * 60 * 1000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiry - 1);
  try {
    expect(await pruneWorkFolderCheckpoints(f.runtimeDir)).toBe(expiry);
    clock.mockReturnValue(expiry);
    if (operation === "prune") expect(await pruneWorkFolderCheckpoints(f.runtimeDir)).toBeUndefined();
    if (operation === "list") expect(await f.list()).toEqual([]);
    if (operation === "read") await expect(f.read(first.id)).rejects.toThrow("project_checkpoint_unavailable");
    await expect(lstat(join(f.store, first.id))).rejects.toMatchObject({code: "ENOENT"});
  } finally { clock.mockRestore(); }
});

it("automatically retires the oldest point across sessions when the 33rd command arrives", async () => {
  const f = await fixture();
  await f.stage("note", "original");
  const initial = await saveWorkFolderCheckpoint(f.input);
  const seed = await f.read(initial.id);
  const first = Date.parse(seed.createdAt) + 1;
  for (let i = 0; i < 32; i++) {
    const sessionId = "sibling";
    const requestId = String(i);
    const id = checkpointId(seed.projectId, sessionId, requestId, seed.mutationId);
    await workFolderStore.save(f.runtimeDir, {...seed, id, sessionId, requestId, createdAt: new Date(first + i).toISOString()});
  }
  const sibling = await listWorkFolderCheckpoints(f.target, "sibling");
  expect(sibling).toHaveLength(32);
  await expect(lstat(join(f.store, initial.id))).rejects.toMatchObject({code: "ENOENT"});
  expect(await f.list()).toEqual([]);
}, 30_000);
