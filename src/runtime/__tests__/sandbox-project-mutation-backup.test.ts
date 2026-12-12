import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { ProjectChangesEnvironments } from "../../web-ui/project-changes/access.js";
import { ProjectRestoreService } from "../../web-ui/project-changes/restore-service.js";
import { collectGuestChanges } from "../command-sandbox/bridge/changes.js";
import { prepareCommandProject } from "../command-sandbox/project-command.js";
import { bindSandboxRequestPaths, resolveSandboxRequest } from "../command-sandbox/request-authority.js";
import { applySandboxReviewFile, saveSandboxChanges } from "../command-sandbox/review/store.js";
import { runtimeProjectRepository } from "../projects/repository.js";

async function fixture(automatic: boolean) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-project-backup-")));
  onTestFinished(() => rm(root, {recursive: true, force: true}));
  const directory = join(root, "project"), runtimeDir = join(root, "runtime"), scratch = join(root, "staging");
  await Promise.all([directory, runtimeDir, scratch].map(path => mkdir(path)));
  const project = await runtimeProjectRepository(runtimeDir).create({id: "selected", name: "Demo", directory,
    createdAt: new Date().toISOString()});
  const session = {id: "conversation", project}, requestId = "task", environment = "dev";
  const target = join(directory, "notes.txt");
  const original = Buffer.from("\ufeffLocal unsaved notes\r\n");
  await writeFile(target, original);
  let active = true;
  const assertSessionLive = async () => { if (!active) throw new Error("session_closed"); };
  const config = {
    paths: {runtimeDir, sessionsDir: join(runtimeDir, "sessions"), attachmentsDir: join(runtimeDir, "attachments"),
      compiledDir: join(runtimeDir, "compiled"), sharedDir: join(runtimeDir, "shared"), traceFile: join(runtimeDir, "trace")},
    requestRunner: {configPath: join(runtimeDir, "config")},
  };
  const host = {services: {config, sessions: {getSessionById: async (id: string) => active && id === session.id ? session : null}}};
  const environments = {environmentConfig: () => undefined, setupRequirement: () => null,
    get: () => host} as unknown as ProjectChangesEnvironments;
  const restore = new ProjectRestoreService(environments, () => environment);
  const {resolver} = await bindSandboxRequestPaths({runtimeDirectory: runtimeDir, sessionId: session.id, requestId, session,
    requestWorkingDirectory: directory, onDispose: () => {}, assertSessionLive});
  const stateDir = join(runtimeDir, "command-sandbox");
  const authority = await resolveSandboxRequest(resolver, stateDir, ".");
  if (authority.kind !== "project") throw new Error("project expected");
  const prepared = await prepareCommandProject(authority.target, {stateDir, agentWorkDir: join(root, "agent-work"),
    workspaceDir: directory}, scratch, automatic, authority.signal, authority);
  const {workspace} = prepared;
  const baseline = new Map(Array.from(workspace.baseline.files, ([path, file]) =>
    [path, {sha256: file.sha256, executable: Boolean(file.mode & 0o111)}]));
  await writeFile(join(workspace.directory, "notes.txt"), "updated");
  const guest = await collectGuestChanges(workspace.directory, baseline, authority.signal);
  return {directory, stateDir, runtimeDir, target, original, guest, workspace,
    save: () => prepared.save(guest.changes, authority.signal), setActive: (value: boolean) => { active = value; },
    access: {assertSessionLive}, restore, scope: [environment, session.id] as const};
}

test.each([true, false])("only manual application makes a per-file restore point (automatic=%s)", async automatic => {
  const f = await fixture(automatic);
  const receipt = await f.save();
  if (!automatic) {
    expect(await readFile(f.target)).toEqual(f.original);
    expect(await f.restore.list(...f.scope)).toEqual([]);
    await applySandboxReviewFile(f.stateDir, receipt.changeSetId!, 0, f.access);
  }
  expect(await readFile(f.target, "utf8")).toBe("updated");
  const points = await f.restore.list(...f.scope);
  if (automatic) {
    expect(receipt.changeSetId).toBeUndefined();
    expect(points).toEqual([]);
    return;
  }
  expect(points).toHaveLength(1);
  const args = [...f.scope, points[0]!.id] as const;
  const files = await f.restore.files(...args);
  expect(files.map(entry => entry.path)).toEqual(["notes.txt"]);
  const ids = files.map(entry => entry.id);
  const preview = await f.restore.preview(...args, ids);
  expect((await f.restore.apply(...args, ids, preview.revision)).applied).toEqual(ids);
  expect(await readFile(f.target)).toEqual(f.original);
});

test("an unavailable backup leaves the live original untouched and the saved review retryable", async () => {
  const f = await fixture(false);
  const storage = join(f.runtimeDir, "project-checkpoints");
  await writeFile(storage, "unavailable");
  const receipt = await f.save();
  expect(receipt.changeSetId).toEqual(expect.any(String));
  expect(await readFile(f.target)).toEqual(f.original);
  await expect(applySandboxReviewFile(f.stateDir, receipt.changeSetId!, 0, f.access)).rejects.toThrow();
  expect(await readFile(f.target)).toEqual(f.original);
  await unlink(storage);
  f.setActive(false);
  await expect(applySandboxReviewFile(f.stateDir, receipt.changeSetId!, 0, f.access)).rejects.toThrow("session_closed");
  expect(await readFile(f.target)).toEqual(f.original);
  f.setActive(true);
  await applySandboxReviewFile(f.stateDir, receipt.changeSetId!, 0, f.access);
  expect(await readFile(f.target, "utf8")).toBe("updated");
});

test("an older proposal without a session cannot overwrite a registered project file", async () => {
  const f = await fixture(false);
  const file = f.guest.changes[0]!;
  const id = await saveSandboxChanges(f.stateDir, f.directory, f.workspace.baseline, [{...file, before: f.original.toString()}]);
  await expect(applySandboxReviewFile(f.stateDir, id, 0, f.access)).rejects.toThrow("sandbox_review_backup_unavailable");
  expect(await readFile(f.target)).toEqual(f.original);
});
