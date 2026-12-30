import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { captureAgentWorkSource, isAgentWorkSource } from "../command-sandbox/agent-work-source.js";
import { prepareCommandProject } from "../command-sandbox/project-command.js";
import type { SandboxProjectIdentity } from "../command-sandbox/request-authority.js";
import * as directorySync from "../command-sandbox/workspace/sync-directories.js";
import { listWorkFolderCheckpoints, readWorkFolderCheckpoint, workFolderTarget } from "../project-checkpoints/work-folder.js";
import { checkpointLimits } from "../project-checkpoints/contracts.js";

let home: string, runtimeState: string, agentWork: string, scratch: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "abot-agent-work-")));
  // The default layout keeps the agent work folder inside the environment's runtime state.
  runtimeState = join(home, ".runtime", "dev");
  agentWork = join(runtimeState, "agent-work");
  scratch = join(home, "scratch");
  await Promise.all([mkdir(agentWork, {recursive: true}), mkdir(scratch)]);
});
afterEach(() => rm(home, {force: true, recursive: true}));

const host = (configured = agentWork) => ({agentWorkDir: configured, workspaceDir: configured,
  stateDir: join(runtimeState, "command-sandbox"), runtimeStateRoot: runtimeState});
function target(directory: string, projectIdentity: SandboxProjectIdentity | undefined) {
  const resolved = createRuntimeToolPathResolver({agentWorkDir: directory, workspaceDir: directory})
    .resolve(".", {requirePath: true, allowedLocations: ["agent_work", "workspace"]});
  return {...resolved, projectIdentity};
}
const signal = () => new AbortController().signal;

test("the configured agent work folder is staged and receives the command's changes", async () => {
  await writeFile(join(agentWork, "list.txt"), "one\ntwo\n");
  const source = await captureAgentWorkSource(agentWork);
  expect(isAgentWorkSource(source)).toBe(true);
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal(),
    {sessionId: "chat", requestId: "command"});
  expect(prepared.workspace.baseline.files.get("list.txt")?.text).toBe("one\ntwo\n");
  const receipt = await prepared.save([
    {path: "list.txt", after: "one\ntwo\nthree\n", executable: false},
    {path: "notes/new.txt", after: "created", executable: false},
  ], signal());
  expect(receipt).toMatchObject({appliedFiles: 2});
  expect(await readFile(join(agentWork, "list.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  expect(await readFile(join(agentWork, "notes/new.txt"), "utf8")).toBe("created");
  const scope = workFolderTarget(runtimeState, source!);
  const points = await listWorkFolderCheckpoints(scope, "chat");
  expect(points).toMatchObject([{status: "complete", fileCount: 1}]);
  const point = await readWorkFolderCheckpoint(scope, "chat", points[0]!.id);
  expect(point?.files).toMatchObject([{path: "list.txt", bytes: Buffer.from("one\ntwo\n").toString("base64")}]);
});

test("a missing or policy-rejected folder is not captured as a source", async () => {
  expect(await captureAgentWorkSource(undefined)).toBeUndefined();
  expect(await captureAgentWorkSource(join(home, "absent"))).toBeUndefined();
  expect(await captureAgentWorkSource(tmpdir())).toBeUndefined();
  const protectedName = join(home, ".ssh");
  await mkdir(protectedName);
  expect(await captureAgentWorkSource(protectedName)).toBeUndefined();
});

test.each(["changed", "oversized original", "oversized replacement", "unavailable", "no owner"])(
  "an incomplete checkpoint stops the entire command before the first directory or file change (%s)", async reason => {
    const original = reason === "oversized original" ? "a".repeat(checkpointLimits.fileBytes + 1) : "delete me";
    const replacement = reason === "oversized replacement" ? "b".repeat(checkpointLimits.fileBytes + 1) : "expansion";
    const removed = join(agentWork, "old.txt"), edited = join(agentWork, "edit.txt");
    await writeFile(removed, original);
    await writeFile(edited, "before");
    const source = await captureAgentWorkSource(agentWork);
    const request = reason === "no owner" ? undefined : {sessionId: "chat", requestId: "command"};
    const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal(), request);
    if (reason === "unavailable") await writeFile(join(runtimeState, "work-folder-checkpoints"), "store offline");
    if (reason === "changed") await writeFile(removed, "newer local bytes");
    const failure = reason.startsWith("oversized") ? "sandbox_sync_checkpoint_limit" : "sandbox_sync_checkpoint_unavailable";
    await expect(prepared.save([
      {path: "new/file.txt", after: "created", executable: false},
      {path: "edit.txt", after: replacement, executable: false},
      {path: "old.txt", after: null, executable: false},
    ], signal(), {created: ["empty"], removed: []})).rejects.toThrow(reason === "changed" ? "sandbox_sync_original_changed" : failure);
    expect(await readFile(removed, "utf8")).toBe(reason === "changed" ? "newer local bytes" : original);
    expect(await readFile(edited, "utf8")).toBe("before");
    for (const path of ["new", "empty"]) await expect(lstat(join(agentWork, path))).rejects.toMatchObject({code: "ENOENT"});
  });

test("a newly occupied destination stops a move before even unrelated edits reach the work folder", async () => {
  await writeFile(join(agentWork, "first.txt"), "untouched");
  await writeFile(join(agentWork, "from.txt"), "moved");
  const source = await captureAgentWorkSource(agentWork);
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal(),
    {sessionId: "chat", requestId: "command"});
  await writeFile(join(agentWork, "to.txt"), "appeared");
  await expect(prepared.save([
    {path: "first.txt", after: "edit", executable: false},
    {path: "to.txt", after: "moved", renamedFrom: "from.txt", executable: false},
    {path: "from.txt", after: null, executable: false},
  ], signal())).rejects.toThrow("sandbox_sync_original_changed");
  expect(await readFile(join(agentWork, "first.txt"), "utf8")).toBe("untouched");
  expect(await readFile(join(agentWork, "from.txt"), "utf8")).toBe("moved");
  expect(await readFile(join(agentWork, "to.txt"), "utf8")).toBe("appeared");
});

test.each([null, "replacement"])("publication rechecks the original after the first directory is created (%s)", async after => {
  const file = join(agentWork, "edit.txt");
  await writeFile(file, "initial");
  const source = await captureAgentWorkSource(agentWork);
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal(),
    {sessionId: "chat", requestId: "command"});
  const sync = directorySync.syncDirectories;
  const spy = vi.spyOn(directorySync, "syncDirectories").mockImplementationOnce(async (...args) => {
    const created = await sync(...args);
    await writeFile(file, "updated");
    return created;
  });
  try {
    await expect(prepared.save([{path: "edit.txt", after, executable: false}], signal(),
      {created: ["empty"], removed: []})).rejects.toThrow("sandbox_sync_publication_changed");
    expect(await readFile(file, "utf8")).toBe("updated");
    expect(await readdir(join(agentWork, "empty"))).toEqual([]);
  } finally { spy.mockRestore(); }
});

test("a create-only command works without a restore point, even when its store is unavailable", async () => {
  const source = await captureAgentWorkSource(agentWork);
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal(),
    {sessionId: "chat", requestId: "command"});
  await writeFile(join(runtimeState, "work-folder-checkpoints"), "store offline");
  const receipt = await prepared.save([{path: "new.txt", after: "added", executable: false}], signal());
  expect(receipt.appliedFiles).toBe(1);
  expect(await readFile(join(agentWork, "new.txt"), "utf8")).toBe("added");
});

test("edits made while publishing the checkpoint block a mixed batch before synchronization", async () => {
  const file = join(agentWork, "notes.txt");
  await writeFile(file, "before");
  const source = await captureAgentWorkSource(agentWork);
  const assertSessionLive = async () => {
    const points = await readdir(join(runtimeState, "work-folder-checkpoints")).catch(() => []);
    if (points.some(name => /^[0-9a-f]{64}$/u.test(name))) await writeFile(file, "edited outside the sandbox");
  };
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal(),
    {sessionId: "chat", requestId: "command", assertSessionLive});
  await expect(prepared.save([
    {path: "new.txt", after: "added", executable: false},
    {path: "notes.txt", after: null, executable: false},
  ], signal())).rejects.toThrow("sandbox_sync_original_changed");
  expect(await readFile(file, "utf8")).toBe("edited outside the sandbox");
  await expect(lstat(join(agentWork, "new.txt"))).rejects.toMatchObject({code: "ENOENT"});
});

test.skipIf(process.platform === "win32")("an alias of the folder is not captured as a source", async () => {
  const alias = join(home, "alias");
  await symlink(agentWork, alias, "dir");
  expect(await captureAgentWorkSource(alias)).toBeUndefined();
});

test("only the configured folder may be a source inside runtime state or receive automatic writeback", async () => {
  const other = join(runtimeState, "other");
  await mkdir(other);
  const forged = {...(await captureAgentWorkSource(agentWork))!, directory: other};
  await expect(prepareCommandProject(target(other, forged), host(), scratch, true, signal()))
    .rejects.toThrow("sandbox_workspace_protected_root");
  const source = await captureAgentWorkSource(agentWork);
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal());
  await rm(agentWork, {recursive: true});
  await expect(prepared.save([{path: "late.txt", after: "late", executable: false}], signal()))
    .rejects.toThrow("sandbox_project_source_changed");
});
