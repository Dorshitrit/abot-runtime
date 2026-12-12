import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { capturedIdentity, type WorkspaceBaseline, type WorkspaceIdentity } from "../command-sandbox/workspace/contracts.js";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";
import { syncDirectories } from "../command-sandbox/workspace/sync-directories.js";

let home: string, root: string, scratch: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "abot-directory-sync-")));
  root = join(home, "project");
  scratch = join(home, "scratch");
  await Promise.all([mkdir(root), mkdir(scratch)]);
});
afterEach(async () => { await rm(home, {recursive: true, force: true}); });

const stage = (relativeCwd = ".") => stageSandboxWorkspace({sourceRoot: root, scratchParent: scratch, stateDir: join(home, "state"), relativeCwd});
const sync = (baseline: WorkspaceBaseline, created: string[], removed: string[] = [], parents = new Map<string, WorkspaceIdentity>()) =>
  syncDirectories(root, baseline, {created, removed}, async () => true, new AbortController().signal, parents);

test("mkdir survives the command boundary and its nested empty folder can be the next cwd", async () => {
  await sync((await stage()).baseline, ["project/empty"]);
  const next = await stage("project/empty");
  expect(await readdir(next.cwd)).toEqual([]);
  await sync(next.baseline, ["renamed/empty"], ["project", "project/empty"]);
  expect(await readdir(root)).toEqual(["renamed"]);
  const renamed = await stage("renamed/empty");
  await sync(renamed.baseline, [], ["renamed/empty", "renamed"]);
  expect(await readdir(root)).toEqual([]);
}, 30_000);

test("creates each shared parent just once before file output, using the current ignore decision", async () => {
  const {baseline} = await stage();
  await writeFile(join(root, ".gitignore"), "unrelated/\n");
  const parents = new Map<string, WorkspaceIdentity>(), checked: string[] = [];
  await syncDirectories(root, baseline, {created: ["site/empty", "site", "site"], removed: []},
    async path => { checked.push(path); return true; }, new AbortController().signal, parents);
  expect(checked).toEqual(["site/", "site/empty/"]);
  expect([...parents.keys()]).toEqual(["site", "site/empty"]);
  await writeFile(join(root, "site/index.html"), "ok");
  expect(await readdir(join(root, "site", "empty"))).toEqual([]);
}, 15_000);

test("reuses only a parent that this command created for file output", async () => {
  const {baseline} = await stage();
  const dir = join(root, "site");
  await mkdir(dir);
  await writeFile(join(dir, "index.html"), "ok");
  const parents = new Map([["site", capturedIdentity(await lstat(dir, {bigint: true}))]]);
  await sync(baseline, ["site/empty"], [], parents);
  expect(await readdir(join(dir, "empty"))).toEqual([]);
  await rename(dir, join(root, "original"));
  await mkdir(dir);
  await expect(sync(baseline, ["site/replacement"], [], parents)).rejects.toThrow();
  expect(await readdir(dir)).toEqual([]);
}, 15_000);

test("rejects traversal, aliases, omitted, protected and ignored directory paths", async () => {
  await mkdir(join(root, "existing"));
  const {baseline} = await stage();
  const protectedView = {...baseline, protectedPaths: [join(root, "internal")], omittedPaths: new Set(["skip"])};
  for (const path of ["", "..", "../outside", "/absolute", "a\\.b", ".git/dir", "EXISTING/dir", "INTERNAL/data", "SKIP/data"])
    await expect(sync(protectedView, [path])).rejects.toThrow();
  await expect(sync(baseline, ["nested/first", "NESTED/other"])).rejects.toThrow();
  await expect(syncDirectories(root, baseline, {created: ["ignored"], removed: []}, async () => false,
    new AbortController().signal, new Map())).rejects.toThrow("sandbox_review_ignored");
  expect(await readdir(root)).toEqual(["existing"]);
});

test("does not remove a replacement, a nonempty directory or an unstaged name", async () => {
  const dir = join(root, "before");
  await mkdir(dir);
  const {baseline} = await stage();
  await writeFile(join(dir, ".env"), "hidden");
  await expect(sync(baseline, [], ["before"])).rejects.toThrow();
  expect(await readFile(join(dir, ".env"), "utf8")).toBe("hidden");
  await rename(dir, join(root, "moved"));
  await mkdir(dir);
  await expect(sync(baseline, [], ["before"])).rejects.toThrow();
  await expect(sync(baseline, [], ["moved"])).rejects.toThrow();
  expect(await readdir(dir)).toEqual([]);
}, 15_000);

test("a redirected parent cannot create or remove directories outside the project", async () => {
  const dir = join(root, "inside"), outside = join(home, "outside");
  await mkdir(join(dir, "empty"), {recursive: true});
  const {baseline} = await stage();
  await rename(dir, outside);
  await symlink(outside, dir, process.platform === "win32" ? "junction" : "dir");
  await expect(sync(baseline, ["inside/new"])).rejects.toThrow();
  await expect(sync(baseline, [], ["inside/empty"])).rejects.toThrow();
  expect(await readdir(outside)).toEqual(["empty"]);
});
