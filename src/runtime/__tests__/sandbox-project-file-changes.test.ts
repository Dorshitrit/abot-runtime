import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { ProjectChangesEnvironments } from "../../web-ui/project-changes/access.js";
import { ProjectRestoreService } from "../../web-ui/project-changes/restore-service.js";
import { collectGuestChanges } from "../command-sandbox/bridge/changes.js";
import { trackGuestProjectFiles } from "../command-sandbox/bridge/project-file-tracking.js";
import { prepareCommandProject } from "../command-sandbox/project-command.js";
import { bindSandboxRequestPaths, resolveSandboxRequest } from "../command-sandbox/request-authority.js";
import { applySandboxReviewFile, listSandboxReviews, readSandboxReview } from "../command-sandbox/review/store.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { listWorkFolderCheckpoints, readWorkFolderCheckpoint, workFolderTarget } from "../project-checkpoints/work-folder.js";

const original = Buffer.from("\ufeffnotes before the command\r\n");
const destinationBefore = Buffer.from("local destination content\r\n");

async function fixture(options: {automatic?: boolean; selected?: boolean; existingDestination?: boolean; executable?: boolean} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-sandbox-changes-")));
  onTestFinished(() => rm(root, {recursive: true, force: true}));
  const directory = join(root, "work"), runtimeDir = join(root, "runtime"), scratch = join(root, "scratch");
  await Promise.all([directory, runtimeDir, scratch].map(path => mkdir(path)));
  const stateDir = join(runtimeDir, "command-sandbox"), source = join(directory, "source.txt"), destination = join(directory, "destination.txt");
  await writeFile(source, original);
  if (options.executable) await chmod(source, 0o751);
  if (options.existingDestination) await writeFile(destination, destinationBefore);
  const project = options.selected === false ? undefined : await runtimeProjectRepository(runtimeDir).create({
    id: "project", name: "Example", directory, createdAt: new Date().toISOString(),
  });
  const session = {id: "chat", project};
  let active = true;
  const assertSessionLive = async () => { if (!active) throw new Error("session_closed"); };
  const access = {assertSessionLive};
  const {resolver, project: sourceIdentity} = await bindSandboxRequestPaths({runtimeDirectory: runtimeDir, sessionId: session.id, session,
    agentWorkDirectory: directory, requestWorkingDirectory: directory, requestId: "command", onDispose: () => {}, assertSessionLive});
  const authority = await resolveSandboxRequest(resolver, stateDir, ".");
  if (authority.kind !== "project") throw new Error("expected a staged source");
  const prepared = await prepareCommandProject(authority.target, {stateDir, agentWorkDir: directory, workspaceDir: directory},
    scratch, options.automatic ?? true, authority.signal, authority);
  async function runOnCopy(operation: (copy: string) => Promise<void>) {
    const {workspace} = prepared;
    const baseline = new Map(Array.from(workspace.baseline.files, ([path, file]) =>
      [path, {sha256: file.sha256, executable: Boolean(file.mode & 0o111)}]));
    const tracked = await trackGuestProjectFiles(workspace.directory, baseline.keys(), authority.signal);
    try {
      await operation(workspace.directory);
      return (await collectGuestChanges(workspace.directory, baseline, authority.signal, tracked)).changes;
    } finally { await tracked.close(); }
  }
  const config = {paths: {runtimeDir, sessionsDir: join(runtimeDir, "sessions"), attachmentsDir: join(runtimeDir, "attachments"),
    compiledDir: join(runtimeDir, "compiled"), sharedDir: join(runtimeDir, "shared"), traceFile: join(runtimeDir, "trace")},
    requestRunner: {configPath: join(runtimeDir, "config")}};
  const host = {services: {config, sessions: {getSessionById: async (id: string) => active && id === session.id ? session : null}}};
  const environments = {environmentConfig: () => undefined, setupRequirement: () => null, get: () => host} as unknown as ProjectChangesEnvironments;
  const restore = new ProjectRestoreService(environments, () => "dev");
  const scope = ["dev", session.id] as const;
  async function restoreBackups(expected: string[]) {
    const saved = [];
    for (const point of await restore.list(...scope)) {
      const files = await restore.files(...scope, point.id);
      saved.push(...files.map(file => file.path));
      const ids = files.map(file => file.id);
      const preview = await restore.preview(...scope, point.id, ids);
      expect((await restore.apply(...scope, point.id, ids, preview.revision)).applied.sort()).toEqual(ids.sort());
    }
    expect(saved.sort()).toEqual(expected.sort());
  }
  const apply = (id: string, index: number) => applySandboxReviewFile(stateDir, id, index, access);
  async function workFolderOriginals() {
    const target = workFolderTarget(runtimeDir, sourceIdentity!);
    const points = await listWorkFolderCheckpoints(target, session.id);
    expect(points).toHaveLength(1);
    const point = await readWorkFolderCheckpoint(target, session.id, points[0]!.id);
    return Object.fromEntries(point!.files.map(file => [file.path, file.kind === "file" && Buffer.from(file.bytes, "base64")]));
  }
  return {source, destination, runtimeDir, stateDir, runOnCopy, restoreBackups, workFolderOriginals,
    setActive: (value: boolean) => { active = value; },
    listBackups: () => restore.list(...scope), apply,
    save: (changes: Parameters<typeof prepared.save>[0]) => prepared.save(changes, authority.signal)};
}

const removeSource = (copy: string) => unlink(join(copy, "source.txt"));
const moveSource = (copy: string) => rename(join(copy, "source.txt"), join(copy, "destination.txt"));
const missing = (path: string) => expect(lstat(path)).rejects.toMatchObject({code: "ENOENT"});

test("manual deletion preserves the selected project's original bytes for restore", async () => {
  const f = await fixture({automatic: false});
  const changes = await f.runOnCopy(removeSource);
  expect(changes).toContainEqual({path: "source.txt", after: null, executable: false, removed: true});
  const receipt = await f.save(changes);
  expect(await readFile(f.source)).toEqual(original);
  expect(await f.listBackups()).toEqual([]);
  await f.apply(receipt.changeSetId!, 0);
  await missing(f.source);
  await f.restoreBackups(["source.txt"]);
  expect(await readFile(f.source)).toEqual(original);
});

test("a manually approved rename keeps the existing file identity and permissions", async () => {
  const f = await fixture({automatic: false, executable: process.platform !== "win32"});
  const before = await lstat(f.source, {bigint: true});
  const changes = await f.runOnCopy(moveSource);
  expect(changes).toContainEqual(expect.objectContaining({path: "destination.txt", renamedFrom: "source.txt"}));
  const receipt = await f.save(changes);
  await f.apply(receipt.changeSetId!, 0);
  await missing(f.source);
  expect(await readFile(f.destination)).toEqual(original);
  const after = await lstat(f.destination, {bigint: true});
  expect([after.dev, after.ino, after.mode]).toEqual([before.dev, before.ino, before.mode]);
  await f.restoreBackups(["source.txt"]);
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination)).toEqual(original);
});

test("approving a move over an existing file keeps both originals available for selective restoration", async () => {
  const f = await fixture({automatic: false, existingDestination: true});
  const before = await lstat(f.source, {bigint: true});
  const receipt = await f.save(await f.runOnCopy(moveSource));
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination)).toEqual(destinationBefore);
  const review = await readSandboxReview(f.stateDir, receipt.changeSetId!);
  const index = review.files.findIndex(file => file.path === "destination.txt");
  expect(index).toBeGreaterThanOrEqual(0);
  expect(review.files.map(row => row.rename)).toEqual(Array(2).fill({from: "source.txt", to: "destination.txt"}));
  await f.apply(receipt.changeSetId!, index);
  await missing(f.source);
  expect(await readFile(f.destination)).toEqual(original);
  expect((await lstat(f.destination, {bigint: true})).ino).toBe(before.ino);
  await f.restoreBackups(["source.txt", "destination.txt"]);
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination)).toEqual(destinationBefore);
});

test.each(["source", "destination"] as const)("the sandbox rename supersedes a concurrent edit to the %s", async changed => {
  const f = await fixture({existingDestination: true});
  const changes = await f.runOnCopy(moveSource);
  await writeFile(f[changed], "newer local bytes");
  const before = await lstat(f.destination, {bigint: true});
  const receipt = await f.save(changes);
  expect(receipt.appliedFiles).toBe(2);
  expect(receipt.changeSetId).toBeUndefined();
  await missing(f.source);
  expect(await readFile(f.destination)).toEqual(original);
  expect((await lstat(f.destination, {bigint: true})).ino).toBe(before.ino);
  expect(await listSandboxReviews(f.stateDir)).toEqual([]);
});

test("a destination first created by the user after the guest rename is preserved", async () => {
  const f = await fixture();
  const changes = await f.runOnCopy(moveSource);
  await writeFile(f.destination, destinationBefore);
  // Exercise destination-first ordering even when the deletion arrives first.
  await expect(f.save([...changes].sort((a, b) => Number(b.after === null) - Number(a.after === null)))).rejects.toThrow();
  expect(await listSandboxReviews(f.stateDir)).toEqual([]);
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination)).toEqual(destinationBefore);
});

test("manual deletion checks live authority before changing the project", async () => {
  const f = await fixture({automatic: false});
  const receipt = await f.save(await f.runOnCopy(removeSource));
  f.setActive(false);
  await expect(f.apply(receipt.changeSetId!, 0)).rejects.toThrow();
  expect(await readFile(f.source)).toEqual(original);
  f.setActive(true);
  await f.apply(receipt.changeSetId!, 0);
  await missing(f.source);
  await f.restoreBackups(["source.txt"]);
  expect(await readFile(f.source)).toEqual(original);
});

test("manual approval leaves both rename paths alone when backup fails", async () => {
  const f = await fixture({automatic: false, existingDestination: true});
  const changes = await f.runOnCopy(moveSource);
  await writeFile(join(f.runtimeDir, "project-checkpoints"), "storage unavailable");
  const receipt = await f.save(changes);
  expect(receipt.changeSetId).toEqual(expect.any(String));
  const review = await readSandboxReview(f.stateDir, receipt.changeSetId!);
  const index = review.files.findIndex(file => file.path === "destination.txt");
  expect(index).toBeGreaterThanOrEqual(0);
  await expect(f.apply(receipt.changeSetId!, index)).rejects.toThrow();
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination)).toEqual(destinationBefore);
});

test("a saved source backup alone cannot authorize replacing the destination", async () => {
  const f = await fixture({automatic: false, existingDestination: true});
  const receipt = await f.save(await f.runOnCopy(moveSource));
  const review = await readSandboxReview(f.stateDir, receipt.changeSetId!);
  const index = review.files.findIndex(file => file.path === "destination.txt");
  const backupDir = join(f.runtimeDir, "project-checkpoints");
  await expect(applySandboxReviewFile(f.stateDir, receipt.changeSetId!, index, {
    assertSessionLive: async () => {
      // Do not re-enter the checkpoint writer's lock from its authorization callback.
      const files = await readdir(backupDir);
      if (files.some(name => !name.startsWith("."))) throw new Error("session_closed_after_first_backup");
    },
  })).rejects.toThrow("session_closed_after_first_backup");
  expect(await f.listBackups()).toHaveLength(1);
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination)).toEqual(destinationBefore);
});

test.each([true, false])("an untracked deletion preserves the configured work folder's original (selected=%s)", async selected => {
  const f = await fixture({selected});
  const changes = await f.runOnCopy(removeSource);
  if (selected) await writeFile(f.source, "newer local bytes");
  const receipt = await f.save(changes.map(({path, after, executable}) => ({path, after, executable})));
  expect(receipt.appliedFiles).toBe(1);
  expect(receipt.changeSetId).toBeUndefined();
  await missing(f.source);
  expect(await listSandboxReviews(f.stateDir)).toEqual([]);
  if (selected) expect(await f.listBackups()).toEqual([]);
  else expect(await f.workFolderOriginals()).toEqual({"source.txt": original});
});

test.each([true, false])("a new rename target receives the source bytes (selected=%s)", async selected => {
  const f = await fixture({selected, executable: process.platform !== "win32"});
  const receipt = await f.save(await f.runOnCopy(moveSource));
  expect(receipt.appliedFiles).toBe(2);
  expect(receipt.changeSetId).toBeUndefined();
  await missing(f.source);
  expect(await readFile(f.destination)).toEqual(original);
  expect(await listSandboxReviews(f.stateDir)).toEqual([]);
  if (selected) expect(await f.listBackups()).toEqual([]);
  else expect(await f.workFolderOriginals()).toEqual({"source.txt": original});
});

test.each([true, false])("editing and moving a file in one command updates both paths (selected=%s)", async selected => {
  const f = await fixture({selected, existingDestination: true});
  const receipt = await f.save(await f.runOnCopy(async copy => {
    await writeFile(join(copy, "source.txt"), "rewritten before the move\n");
    await moveSource(copy);
  }));
  expect(receipt.appliedFiles).toBe(2);
  expect(receipt.changeSetId).toBeUndefined();
  await missing(f.source);
  expect(await readFile(f.destination, "utf8")).toBe("rewritten before the move\n");
  expect(await listSandboxReviews(f.stateDir)).toEqual([]);
  if (selected) expect(await f.listBackups()).toEqual([]);
  else expect(await f.workFolderOriginals()).toEqual({"source.txt": original, "destination.txt": destinationBefore});
});

test("deletion cannot reach a host file absent from the command's baseline", async () => {
  const f = await fixture();
  await writeFile(f.destination, destinationBefore);
  await expect(f.save([{path: "destination.txt", after: null, executable: false}])).rejects.toThrow("sandbox_sync_unknown_file");
  expect(await readFile(f.destination)).toEqual(destinationBefore);
  expect(await listSandboxReviews(f.stateDir)).toEqual([]);
});

test("manual approval still refuses an untracked deletion", async () => {
  const f = await fixture({automatic: false});
  await f.runOnCopy(removeSource);
  const receipt = await f.save([{path: "source.txt", after: null, executable: false}]);
  expect(receipt.changeSetId).toEqual(expect.any(String));
  expect(await readFile(f.source)).toEqual(original);
  await expect(f.apply(receipt.changeSetId!, 0)).rejects.toThrow();
  expect(await readFile(f.source)).toEqual(original);
});

test("manual approval of copy then unlink retains the source until the destination is published", async () => {
  const f = await fixture({automatic: false});
  const changes = await f.runOnCopy(async copy => {
    await copyFile(join(copy, "source.txt"), join(copy, "destination.txt"));
    await removeSource(copy);
  });
  await writeFile(f.destination, "created on host");
  const {changeSetId} = await f.save(changes);
  const review = await readSandboxReview(f.stateDir, changeSetId!);
  const source = review.files.findIndex(row => row.path === "source.txt");
  await expect(f.apply(changeSetId!, source)).rejects.toThrow("sandbox_review_pending_writes");
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination, "utf8")).toBe("created on host");
  await unlink(f.destination);
  await f.apply(changeSetId!, review.files.findIndex(row => row.path === "destination.txt"));
  await f.apply(changeSetId!, source);
  expect(await readFile(f.destination)).toEqual(original);
  await missing(f.source);
});

test("manual approval of a move into a new directory leaves the tree unchanged if backup fails", async () => {
  const f = await fixture({automatic: false});
  const changes = await f.runOnCopy(async copy => {
    await mkdir(join(copy, "new-dir"));
    await rename(join(copy, "source.txt"), join(copy, "new-dir", "destination.txt"));
  });
  await writeFile(join(f.runtimeDir, "project-checkpoints"), "store unavailable");
  const receipt = await f.save(changes);
  await expect(f.apply(receipt.changeSetId!, 0)).rejects.toThrow();
  expect(await readFile(f.source)).toEqual(original);
  await missing(join(dirname(f.source), "new-dir"));
});

test("a rename refused at publication can be retried from either row", async () => {
  const f = await fixture({automatic: false});
  const {changeSetId} = await f.save(await f.runOnCopy(moveSource));
  const review = await readSandboxReview(f.stateDir, changeSetId!);
  const source = review.files.findIndex(row => row.path === "source.txt");
  await expect(applySandboxReviewFile(f.stateDir, changeSetId!, source, {
    assertSessionLive: () => writeFile(f.destination, "created while backing up"),
  })).rejects.toThrow();
  expect(await readFile(f.source)).toEqual(original);
  expect(await readFile(f.destination, "utf8")).toBe("created while backing up");
  expect((await readSandboxReview(f.stateDir, changeSetId!)).files.map(row => row.status)).toEqual(["pending", "pending"]);
  await unlink(f.destination);
  await f.apply(changeSetId!, review.files.findIndex(row => row.path === "destination.txt"));
  await missing(f.source);
  expect(await readFile(f.destination)).toEqual(original);
});
