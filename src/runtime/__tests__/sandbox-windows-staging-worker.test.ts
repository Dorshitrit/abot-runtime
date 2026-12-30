import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import * as policy from "../command-sandbox/workspace/policy.js";
import { syncWorkspace } from "../command-sandbox/workspace/sync-files.js";
import { syncWindowsFile } from "../command-sandbox/workspace/windows-sync.js";
import { capturedIdentity } from "../command-sandbox/workspace/contracts.js";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";

async function fixture() {
  // The Windows project policy excludes AppData, including the default temp folder.
  const root = await mkdtemp(join(process.platform === "win32" ? homedir() : tmpdir(), "abot-qa-windows-stage-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "project");
  const scratchParent = join(root, "scratch");
  await mkdir(join(sourceRoot, "nested"), { recursive: true });
  await mkdir(scratchParent);
  await writeFile(join(sourceRoot, "root.txt"), "root");
  const note = join(sourceRoot, "nested", "note.txt");
  await writeFile(note, "first");
  function stage(signal?: AbortSignal) {
    return stageSandboxWorkspace({ sourceRoot, scratchParent, relativeCwd: ".", stateDir: join(root, "state"), signal });
  }
  return { note, sourceRoot, scratchParent, stage };
}

// Run against the host's real reader, including native Windows CI. Root bytes
// have been read and the nested directory is known but hasn't been opened yet.
function afterRootRead(change: () => void) {
  const check = policy.protectedWorkspaceText;
  const spy = vi.spyOn(policy, "protectedWorkspaceText").mockImplementationOnce(text => {
    expect(text).toBe("root");
    change();
    return check(text);
  });
  onTestFinished(() => { spy.mockRestore(); });
}

test("an unrelated writer in another folder does not interrupt staging", {timeout: 30_000}, async () => {
  const {sourceRoot, stage} = await fixture();
  const nested = join(sourceRoot, "nested");
  afterRootRead(() => {
    writeFileSync(join(nested, "new.txt"), "concurrent");
    const later = new Date(Date.now() + 5000);
    utimesSync(nested, later, later);
  });
  const first = await stage();
  expect(await readFile(join(first.directory, "root.txt"), "utf8")).toBe("root");
  expect(await readFile(join(first.directory, "nested/note.txt"), "utf8")).toBe("first");
  const next = await stage();
  expect(await readFile(join(next.directory, "nested/new.txt"), "utf8")).toBe("concurrent");
});

test("a later edit keeps the bytes already read and the next command sees the edit", {timeout: 30_000}, async () => {
  const {sourceRoot, stage} = await fixture();
  afterRootRead(() => writeFileSync(join(sourceRoot, "root.txt"), "updated"));
  const first = await stage();
  expect(await readFile(join(first.directory, "root.txt"), "utf8")).toBe("root");
  expect(first.baseline.files.get("root.txt")?.text).toBe("root");
  expect(await readFile(join((await stage()).directory, "root.txt"), "utf8")).toBe("updated");
});

test("a file moved after reading can disappear from the next copy", {timeout: 30_000}, async () => {
  const {sourceRoot, stage} = await fixture();
  afterRootRead(() => renameSync(join(sourceRoot, "root.txt"), join(sourceRoot, "renamed.txt")));
  const first = await stage();
  expect(await readFile(join(first.directory, "root.txt"), "utf8")).toBe("root");
  const next = await stage();
  expect(next.baseline.files.has("root.txt")).toBe(false);
  expect(await readFile(join(next.directory, "renamed.txt"), "utf8")).toBe("root");
});

test("a newly ignored path cannot enter the command's copy", {timeout: 30_000}, async () => {
  const {sourceRoot, scratchParent, stage} = await fixture();
  afterRootRead(() => writeFileSync(join(sourceRoot, "nested/.gitignore"), "note.txt\n"));
  await expect(stage()).rejects.toThrow("sandbox_workspace_changed");
  expect(await readdir(scratchParent)).toEqual([]);
});

test("moving the original does not bypass a new exclusion of the copied path", {timeout: 30_000}, async () => {
  const {sourceRoot, scratchParent, stage} = await fixture();
  afterRootRead(() => {
    renameSync(join(sourceRoot, "root.txt"), join(sourceRoot, "moved.txt"));
    writeFileSync(join(sourceRoot, ".gitignore"), "root.txt\n");
  });
  await expect(stage()).rejects.toThrow("sandbox_workspace_changed");
  expect(await readdir(scratchParent)).toEqual([]);
});

test("a different directory at the same path still stops staging", {timeout: 30_000}, async () => {
  const {sourceRoot, scratchParent, stage} = await fixture();
  afterRootRead(() => {
    renameSync(join(sourceRoot, "nested"), join(sourceRoot, "moved"));
    mkdirSync(join(sourceRoot, "nested"));
    writeFileSync(join(sourceRoot, "nested/note.txt"), "replacement");
  });
  await expect(stage()).rejects.toThrow(/sandbox_workspace_/);
  expect(await readdir(scratchParent)).toEqual([]);
});

function observePowerShell(onSpawn?: () => void) {
  const children: ChildProcess[] = [];
  const events = channel("child_process");
  function collect(message: unknown) {
    const child = (message as { process: ChildProcess }).process;
    child.once("spawn", () => {
      if (basename(child.spawnfile).toLowerCase() !== "powershell.exe") return;
      children.push(child);
      onSpawn?.();
    });
  }
  events.subscribe(collect);
  onTestFinished(() => { events.unsubscribe(collect); });
  return children;
}

function hasExited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null;
}

describe.skipIf(process.platform !== "win32")("native Windows workspace staging", () => {
  test("uses one PowerShell process per stage and reads fresh bytes in the next stage", { timeout: 30_000 }, async () => {
    const project = await fixture();
    const children = observePowerShell();
    const first = await project.stage();
    expect(await readFile(join(first.directory, "nested", "note.txt"), "utf8")).toBe("first");
    expect(children.length).toBe(1);
    expect(hasExited(children[0])).toBe(true);

    await writeFile(project.note, "second");
    const second = await project.stage();
    expect(second.directory).not.toBe(first.directory);
    expect(await readFile(join(second.directory, "nested", "note.txt"), "utf8")).toBe("second");
    expect(await readFile(join(first.directory, "nested", "note.txt"), "utf8")).toBe("first");
    expect(children.length).toBe(2);
    expect(hasExited(children[1])).toBe(true);
  });

  test("aborting during helper startup closes the child and discards its scratch directory", { timeout: 30_000 }, async () => {
    const project = await fixture();
    const controller = new AbortController();
    const reason = new Error("cancelled QA staging");
    const children = observePowerShell(() => controller.abort(reason));
    await expect(project.stage(controller.signal)).rejects.toBe(reason);
    expect(children.length).toBe(1);
    expect(hasExited(children[0])).toBe(true);
    expect(await readdir(project.scratchParent)).toEqual([]);
  });
});

test("rejects invalid sync targets before starting the Windows helper", async () => {
  const path = tmpdir();
  const id = capturedIdentity(await lstat(path, {bigint: true}));
  const sync = (name: string, after: string | null) =>
    syncWindowsFile(path, id, name, id, after, false, new AbortController().signal);
  for (const name of ["", "../escaped", "a\\b", "nested/notes.txt:stream", "nested/.env"])
    await expect(sync(name, "text")).rejects.toThrow("sandbox_sync_path");
  for (const name of ["../escape", "nested/NOTES.txt", "notes.txt:stream"])
    await expect(syncWindowsFile(path, id, "notes.txt", id, null, true, new AbortController().signal, name))
      .rejects.toThrow("sandbox_sync_path");
  await expect(sync("new.txt", null)).rejects.toThrow("sandbox_sync_path");
});

describe.skipIf(process.platform !== "win32")("native Windows sandbox writeback", () => {
  test("compares the backed-up original on the same handle used to write or remove", {timeout: 60_000}, async () => {
    const {stage, note} = await fixture();
    const {sourceRoot, baseline} = await stage();
    const {text: _text, ...expected} = baseline.files.get("nested/note.txt")!;
    const sync = (after: string | null) => syncWindowsFile(sourceRoot, baseline.rootIdentity, "nested/note.txt",
      baseline.directories.get("nested")!, after, true, AbortSignal.timeout(15_000), undefined, expected);
    await sync("first update");
    expect(await readFile(note, "utf8")).toBe("first update");
    await expect(sync("must not overwrite")).rejects.toThrow("sandbox_sync_publication_changed");
    await expect(sync(null)).rejects.toThrow("sandbox_sync_publication_changed");
    expect(await readFile(note, "utf8")).toBe("first update");
  });

  test("case-only moves keep the original file and can edit it through the same handle", {timeout: 60_000}, async () => {
    const {stage, scratchParent} = await fixture();
    const {sourceRoot, baseline} = await stage();
    const result = await syncWorkspace(sourceRoot, baseline, [
      {path: "ROOT.txt", renamedFrom: "root.txt", after: "root", executable: false},
      {path: "root.txt", after: null, executable: false},
      {path: "nested/note.txt", after: null, executable: false},
      {path: "nested/NOTE.txt", renamedFrom: "nested/note.txt", after: "edited", executable: false},
    ], undefined, scratchParent, AbortSignal.timeout(45_000));
    expect(result.appliedPaths.size).toBe(4);
    expect((await readdir(sourceRoot)).sort()).toEqual(["ROOT.txt", "nested"]);
    expect(await readFile(join(sourceRoot, "ROOT.txt"), "utf8")).toBe("root");
    expect(await readdir(join(sourceRoot, "nested"))).toEqual(["NOTE.txt"]);
    expect(await readFile(join(sourceRoot, "nested/NOTE.txt"), "utf8")).toBe("edited");
  });

  async function syncFixture() {
    const {stage, scratchParent} = await fixture();
    const {sourceRoot, baseline} = await stage();
    const dir = join(sourceRoot, "nested");
    const sync = (after: string | null, existing = true) => syncWindowsFile(sourceRoot, baseline.rootIdentity,
      "nested/notes.txt", baseline.directories.get("nested")!, after, existing, AbortSignal.timeout(15_000));
    return {outside: scratchParent, dir, file: join(dir, "notes.txt"), sync};
  }

  test("creates exclusively, updates in place and removes a regular file", {timeout: 60_000}, async () => {
    const {file, sync} = await syncFixture();
    await sync("first version", false);
    const original = await lstat(file, {bigint: true});
    await expect(sync("collision", false)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("first version");
    await writeFile(file, "changed by another process");
    await writeFile(file + ":note", "metadata");
    expect(await readFile(file + ":note", "utf8")).toBe("metadata");
    await sync("קצר");
    expect(await readFile(file, "utf8")).toBe("קצר");
    expect((await lstat(file, {bigint: true})).ino).toBe(original.ino);
    expect(await readFile(file + ":note", "utf8")).toBe("metadata");
    await sync("");
    expect(await readFile(file, "utf8")).toBe("");
    await sync(null);
    await expect(lstat(file)).rejects.toMatchObject({code: "ENOENT"});
  });

  test("refuses hard links and a redirected parent without touching the target", {timeout: 60_000}, async () => {
    const {outside, dir, file, sync} = await syncFixture();
    const target = join(outside, "notes.txt");
    await writeFile(target, "original");
    await link(target, file);
    await expect(sync("replace")).rejects.toThrow();
    await expect(sync(null)).rejects.toThrow();
    await rm(file);
    await rename(dir, join(outside, "parked"));
    await symlink(outside, dir, "junction");
    await expect(sync("replace")).rejects.toThrow();
    await expect(sync(null)).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe("original");
  });
});
