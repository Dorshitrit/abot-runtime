import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as writer from "../command-sandbox/review/apply.js";
import type { Proposal, ReviewChange } from "../command-sandbox/review/contracts.js";
import { reviewRoot, withSavedProposal } from "../command-sandbox/review/persistence.js";
import { applySandboxReviewFile, downloadSandboxPatch, listSandboxReviews, persistAndApplySandboxChanges, readSandboxReview, saveSandboxChanges } from "../command-sandbox/review/store.js";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";

let home: string, project: string, state: string, scratch: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "abot-auto-apply-")));
  project = join(home, "project"); state = join(home, "state"); scratch = join(home, "scratch");
  await Promise.all([mkdir(project), mkdir(scratch)]);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(home, {force: true, recursive: true}); });

const stage = () => stageSandboxWorkspace({sourceRoot: project, scratchParent: scratch, stateDir: state, relativeCwd: "."});
const add = (path: string, after: string): ReviewChange => ({path, before: null, after, executable: false});
const controller = () => new AbortController();
const absent = (path: string) => expect(lstat(join(project, path))).rejects.toMatchObject({code: "ENOENT"});

test("publishes a bound text edit and a new file without leaving a completed review", async () => {
  await mkdir(join(project, "src")); await writeFile(join(project, "src", "main.txt"), "old");
  const source = await stage();
  const result = await persistAndApplySandboxChanges(state, project, source.baseline,
    [{...add("src/main.txt", "updated"), before: "old"}, add("src/new.txt", "new")], controller().signal);
  expect(result).toEqual({applied: 2, pending: 0});
  expect(await readFile(join(project, "src/main.txt"), "utf8")).toBe("updated");
  expect(await readFile(join(project, "src/new.txt"), "utf8")).toBe("new");
  expect(await listSandboxReviews(state)).toEqual([]);
});

test("retains a stale concurrent request and a deletion while publishing eligible nested files", async () => {
  await writeFile(join(project, "file.txt"), "old"); await writeFile(join(project, "remove.txt"), "keep");
  const [a, b] = await Promise.all([stage(), stage()]);
  const change = {...add("file.txt", "winner"), before: "old"};
  expect(await persistAndApplySandboxChanges(state, project, a.baseline, [change], controller().signal)).toEqual({applied: 1, pending: 0});
  const receipt = await persistAndApplySandboxChanges(state, project, b.baseline, [
    {...change, after: "stale"}, {path: "remove.txt", before: "keep", after: null, executable: false},
    add("new/component.ts", "new"), add("allowed.ts", "accepted"),
  ], controller().signal);
  expect(receipt).toMatchObject({applied: 2, pending: 2, changeSetId: expect.any(String)});
  expect(await readFile(join(project, "file.txt"), "utf8")).toBe("winner");
  expect(await readFile(join(project, "remove.txt"), "utf8")).toBe("keep");
  expect(await readFile(join(project, "new/component.ts"), "utf8")).toBe("new");
  const patch = await downloadSandboxPatch(state, receipt.changeSetId!);
  expect(patch).toContain("remove.txt");
  expect(patch).not.toContain("allowed.ts");
  expect((await readSandboxReview(state, receipt.changeSetId!)).files.map(file => file.status))
    .toEqual(["pending", "pending", "applied", "applied"]);
});

test("writes a site's files into shared new subfolders under the staged project directory", async () => {
  await mkdir(join(project, "app"));
  const source = await stage();
  const paths = ["app/site/index.html", "app/site/assets/style.css", "app/site/assets/main.js", "app/site/items.json"];
  const applied = new Set<string>();
  const result = await persistAndApplySandboxChanges(state, project, source.baseline, paths.map(path => add(path, path)),
    controller().signal, applied);
  expect(result).toEqual({applied: 4, pending: 0});
  expect([...applied]).toEqual(paths);
  for (const path of paths) expect(await readFile(join(project, path), "utf8")).toBe(path);
});

test("an existing empty directory tree is available when the project excludes other directories", async () => {
  await mkdir(join(project, "layout/empty"), {recursive: true});
  await mkdir(join(project, "private/empty"), {recursive: true});
  await mkdir(join(project, "unlisted"));
  await writeFile(join(project, "unlisted/cache.tmp"), "cached");
  await mkdir(join(project, "nested/.git"), {recursive: true});
  await writeFile(join(project, ".gitignore"), "private/\n*.tmp\n");
  const source = await stage();
  expect(source.baseline.directories.has("layout/empty")).toBe(true);
  for (const path of ["private", "nested", "unlisted"]) expect(source.baseline.directories.has(path)).toBe(false);
  const result = await persistAndApplySandboxChanges(state, project, source.baseline,
    [add("layout/empty/page.txt", "page")], controller().signal);
  expect(result).toEqual({applied: 1, pending: 0});
  expect(await readFile(join(project, "layout/empty/page.txt"), "utf8")).toBe("page");
});

test("fresh and saved reviews never adopt a replacement for a folder created by this proposal", async () => {
  const source = await stage();
  const id = await saveSandboxChanges(state, project, source.baseline, [add("site/a.txt", "a"), add("site/b.txt", "b")]);
  await applySandboxReviewFile(state, id, 0);
  await rename(join(project, "site"), join(project, "earlier"));
  await mkdir(join(project, "site"));
  await expect(applySandboxReviewFile(state, id, 1)).rejects.toThrow("sandbox_review_source_changed");
  await absent("site/b.txt");
  await absent("earlier/b.txt");
});

test("reading a legacy review leaves the host alone; explicit apply can create a single root-level folder", async () => {
  const source = await stage();
  const proposal: Proposal = {version: 1, nonce: "legacy", createdAt: new Date().toISOString(), sourceRoot: project,
    rootIdentity: source.baseline.rootIdentity, ignoreFingerprint: source.baseline.ignoreFingerprint,
    files: ["site/a.txt", "site/b.txt", "other/deep/x.txt"].map(path => ({...add(path, path), original: null, parent: null}))};
  const id = await withSavedProposal(await reviewRoot(state, true), proposal, async id => id);
  const review = await readSandboxReview(state, id);
  expect(review.files.map(file => file.downloadOnly)).toEqual([undefined, undefined, expect.any(String)]);
  await absent("site");
  await applySandboxReviewFile(state, id, 0);
  await applySandboxReviewFile(state, id, 1);
  expect(await readFile(join(project, "site/a.txt"), "utf8")).toBe("site/a.txt");
  expect(await readFile(join(project, "site/b.txt"), "utf8")).toBe("site/b.txt");
  await expect(applySandboxReviewFile(state, id, 2)).rejects.toThrow();
  await absent("other");
});

test("excluded output and secret names leave missing project folders untouched", async () => {
  await writeFile(join(project, ".gitignore"), "ignored/\n");
  const source = await stage();
  const result = await persistAndApplySandboxChanges(state, project, source.baseline,
    [add("ignored/sub/file.txt", "ignore")], controller().signal);
  expect(result).toMatchObject({applied: 0, pending: 1});
  await absent("ignored");
  await expect(saveSandboxChanges(state, project, source.baseline, [add("new/.env", "protected")])).rejects.toThrow();
  await absent("new");
});

test("never publishes a previously nonexistent ignored file, including after a proposed ignore edit", async () => {
  await writeFile(join(project, ".gitignore"), "*.cache\n");
  const source = await stage();
  const receipt = await persistAndApplySandboxChanges(state, project, source.baseline,
    [{...add(".gitignore", "other\n"), before: "*.cache\n"}, add("new.cache", "ignored"), add("public.ts", "ok")], controller().signal);
  expect(receipt).toMatchObject({applied: 2, pending: 1});
  await absent("new.cache");
  await expect(applySandboxReviewFile(state, receipt.changeSetId!, 1)).rejects.toThrow("sandbox_review_ignored");
  await absent("new.cache");
});

test("recognizes a replaced original ignore policy before accepting a new filename", async () => {
  await writeFile(join(project, ".gitignore"), "private.out\n");
  const source = await stage();
  await writeFile(join(project, ".gitignore"), "renamed-rule\n");
  const receipt = await persistAndApplySandboxChanges(state, project, source.baseline, [add("private.out", "ignored")], controller().signal);
  expect(receipt).toMatchObject({applied: 0, pending: 1});
  await absent("private.out");
});

test("cancellation during a batch preserves the acknowledged write and its pending siblings", async () => {
  const source = await stage(), stop = controller(), original = writer.applyReviewedFile;
  vi.spyOn(writer, "applyReviewedFile").mockImplementation(async (...args) => {
    await original(...args);
    stop.abort();
  });
  const receipt = await persistAndApplySandboxChanges(state, project, source.baseline,
    [add("first.txt", "received"), add("second.txt", "later")], stop.signal);
  expect(receipt).toMatchObject({applied: 1, pending: 1});
  expect(await readFile(join(project, "first.txt"), "utf8")).toBe("received");
  await absent("second.txt");
  expect((await readSandboxReview(state, receipt.changeSetId!)).files.map(file => file.status)).toEqual(["applied", "pending"]);
});

test("keeps a new folder pending if that missing name now belongs to a different directory", async () => {
  const source = await stage();
  await mkdir(join(project, "new"));
  const result = await persistAndApplySandboxChanges(state, project, source.baseline,
    [add("new/file.txt", "new")], controller().signal);
  expect(result).toMatchObject({applied: 0, pending: 1});
  await absent("new/file.txt");
});

test("revalidates the directory binding after the durable applying marker", async () => {
  await writeFile(join(project, "main.txt"), "old");
  const source = await stage(), original = writer.applyReviewedFile;
  const {rename} = await import("node:fs/promises");
  vi.spyOn(writer, "applyReviewedFile").mockImplementationOnce((proposal, file, starting) =>
    original(proposal, file, async () => {
      await starting();
      // Model an unrelated workspace move after authorization. Neither the moved
      // directory nor its new occupant should receive the pending write.
      await rename(project, join(home, "moved"));
      await mkdir(project);
    }));
  const result = await persistAndApplySandboxChanges(state, project, source.baseline,
    [add("fresh.txt", "new")], controller().signal);
  expect(result).toMatchObject({applied: 0, pending: 1});
  await absent("fresh.txt");
  await expect(lstat(join(home, "moved", "fresh.txt"))).rejects.toMatchObject({code: "ENOENT"});
});

test("binds Git rules outside a selected project without copying private rule contents", async () => {
  const metadata = join(home, ".git");
  await Promise.all(["refs", "objects", "info"].map(name => mkdir(join(metadata, name), {recursive: true})));
  await writeFile(join(metadata, "HEAD"), "ref: refs/heads/main\n");
  const exclude = join(metadata, "info", "exclude");
  await writeFile(exclude, "hidden.result\n");
  const source = await stage();
  expect(source.baseline.ignoreFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  await writeFile(exclude, "other.result\n");
  const result = await persistAndApplySandboxChanges(state, project, source.baseline,
    [add("hidden.result", "must remain pending")], controller().signal);
  expect(result).toMatchObject({applied: 0, pending: 1});
  await absent("hidden.result");
});

test("cannot publish an omitted name through a Unicode/case alias", async () => {
  await writeFile(join(project, "Café.data"), Buffer.from([0xff, 0]));
  const source = await stage();
  await expect(persistAndApplySandboxChanges(state, project, source.baseline,
    [add("CAFE\u0301.DATA", "text")], controller().signal)).rejects.toThrow("sandbox_review_omitted_path");
  expect(await readFile(join(project, "Café.data"))).toEqual(Buffer.from([0xff, 0]));
});

test("an alias of an original filename cannot resurrect a separately removed file", async () => {
  await writeFile(join(project, "Visible.txt"), "original");
  const source = await stage();
  await rm(join(project, "Visible.txt"));
  await expect(persistAndApplySandboxChanges(state, project, source.baseline, [add("VISIBLE.txt", "new")], controller().signal))
    .rejects.toThrow("sandbox_review_path");
  await absent("VISIBLE.txt");
});

test.skipIf(process.platform === "win32")("a project alias must resolve to the saved canonical location before applying", async () => {
  const {symlink} = await import("node:fs/promises");
  const source = await stage();
  const alias = join(home, "project-alias");
  await symlink(project, alias, "dir");
  await expect(persistAndApplySandboxChanges(state, alias, source.baseline, [add("result.txt", "new")], controller().signal))
    .rejects.toThrow("sandbox_review_source_changed");
  await absent("result.txt");
});


test("two simultaneous requests for the same original have one acknowledged writer", async () => {
  await writeFile(join(project, "main.txt"), "base");
  const [first, second] = await Promise.all([stage(), stage()]);
  const write = (source: typeof first, value: string) => persistAndApplySandboxChanges(state, project, source.baseline,
    [{...add("main.txt", value), before: "base"}], controller().signal);
  const results = await Promise.all([write(first, "first"), write(second, "second")]);
  expect(results.map(item => item.applied).sort()).toEqual([0, 1]);
  expect(results.map(item => item.pending).sort()).toEqual([0, 1]);
  expect(await readFile(join(project, "main.txt"), "utf8")).toBe(results[0].applied ? "first" : "second");
});
