import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as writer from "../command-sandbox/review/apply.js";
import type { Proposal, ReviewChange } from "../command-sandbox/review/contracts.js";
import { reviewRoot, withSavedProposal } from "../command-sandbox/review/persistence.js";
import { applySandboxReviewFile, listSandboxReviews, readSandboxReview, saveSandboxChanges, saveSandboxReviewWithReceipt } from "../command-sandbox/review/store.js";
import { syncWorkspace } from "../command-sandbox/workspace/sync-files.js";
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
const sync = (source: Awaited<ReturnType<typeof stage>>, changes: ReviewChange[], signal = new AbortController().signal) =>
  syncWorkspace(project, source.baseline, changes, undefined, scratch, signal).then(result => result.appliedPaths);
const absent = (path: string) => expect(lstat(join(project, path))).rejects.toMatchObject({code: "ENOENT"});

test("a later command applies its edits, creations and deletion even when another command finished first", async () => {
  await mkdir(join(project, "src"));
  await writeFile(join(project, "src/main.txt"), "old");
  await writeFile(join(project, "remove.txt"), "old");
  const [first, second] = await Promise.all([stage(), stage()]);
  expect(await sync(first, [add("src/main.txt", "first")])).toEqual(new Set(["src/main.txt"]));
  const result = await sync(second, [
    add("src/main.txt", "second"), add("src/new.txt", "new"), {...add("remove.txt", ""), after: null},
  ]);
  expect(result).toEqual(new Set(["src/main.txt", "src/new.txt", "remove.txt"]));
  expect(await readFile(join(project, "src/main.txt"), "utf8")).toBe("second");
  expect(await readFile(join(project, "src/new.txt"), "utf8")).toBe("new");
  await absent("remove.txt");
  expect(await listSandboxReviews(state)).toEqual([]);
});

test("a directory move cannot split off its visible files while excluded children remain", async () => {
  await mkdir(join(project, "old"));
  await writeFile(join(project, "old/main.txt"), "source");
  await writeFile(join(project, "old/.env"), "excluded");
  const source = await stage();
  await expect(syncWorkspace(project, source.baseline, [
    add("new/main.txt", "source"), {...add("old/main.txt", ""), after: null},
  ], {created: [], removed: ["old"]}, scratch, new AbortController().signal)).rejects.toThrow("sandbox_sync_directory_not_empty");
  expect(await readFile(join(project, "old/main.txt"), "utf8")).toBe("source");
  expect(await readFile(join(project, "old/.env"), "utf8")).toBe("excluded");
  await absent("new");
});

test("writes a site's files into shared new subfolders under the staged project directory", async () => {
  await mkdir(join(project, "app"));
  const source = await stage();
  const paths = ["app/site/index.html", "app/site/assets/style.css", "app/site/assets/main.js", "app/site/items.json"];
  const applied = await sync(source, paths.map(path => add(path, path)));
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
  expect(await sync(source, [add("layout/empty/page.txt", "page")])).toEqual(new Set(["layout/empty/page.txt"]));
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
  await expect(sync(source, [add("ignored/sub/file.txt", "ignore")])).rejects.toThrow("sandbox_sync_ignored");
  await absent("ignored");
  await expect(sync(source, [add("new/.env", "protected")])).rejects.toThrow("sandbox_review_path");
  await absent("new");
});

test("a proposed ignore edit cannot authorize publishing another output in the same command", async () => {
  await writeFile(join(project, ".gitignore"), "*.cache\n");
  const source = await stage();
  const changes = [{...add(".gitignore", "other\n"), before: "*.cache\n"}, add("new.cache", "ignored"), add("public.ts", "ok")];
  await expect(sync(source, changes)).rejects.toThrow("sandbox_sync_ignored");
  expect(await readFile(join(project, ".gitignore"), "utf8")).toBe("*.cache\n");
  await absent("new.cache");
  await absent("public.ts");
  const review = await saveSandboxChanges(state, project, source.baseline, changes);
  await expect(applySandboxReviewFile(state, review, 1)).rejects.toThrow("sandbox_review_ignored");
  await absent("new.cache");
});

test("a file omitted during staging stays protected after its ignore rule is removed", async () => {
  await writeFile(join(project, ".gitignore"), "private.out\n");
  await writeFile(join(project, "private.out"), "private");
  const source = await stage();
  expect(source.baseline.omittedPaths?.has("private.out")).toBe(true);
  await writeFile(join(project, ".gitignore"), "renamed-rule\n");
  await expect(sync(source, [add("private.out", "ignored")])).rejects.toThrow("sandbox_review_omitted_path");
  expect(await readFile(join(project, "private.out"), "utf8")).toBe("private");
});

test("a new ignore rule governs files that did not exist when the command started", async () => {
  const source = await stage();
  await writeFile(join(project, ".gitignore"), "private.out\n");
  await expect(sync(source, [add("private.out", "ignored")])).rejects.toThrow("sandbox_sync_ignored");
  await absent("private.out");
  await sync(source, [add("public.out", "ok")]);
  expect(await readFile(join(project, "public.out"), "utf8")).toBe("ok");
});

test("cancellation during sync stops further writes and leaves no pending proposal", async () => {
  const source = await stage(), stop = new AbortController();
  const check = stop.signal.throwIfAborted.bind(stop.signal);
  vi.spyOn(stop.signal, "throwIfAborted").mockImplementation(() => {
    if (existsSync(join(project, "first.txt"))) stop.abort();
    check();
  });
  await expect(sync(source, [add("first.txt", "received"), add("second.txt", "later")], stop.signal))
    .rejects.toMatchObject({name: "AbortError"});
  expect(await readFile(join(project, "first.txt"), "utf8")).toBe("received");
  await absent("second.txt");
  expect(await listSandboxReviews(state)).toEqual([]);
});

test("a review-only receipt counts all files but only names a bounded sample of printable non-secret project paths", async () => {
  const source = await stage();
  const names = ["ghp_" + "a".repeat(30), "x".repeat(161), "document\u202e.txt", "one.txt", "two.txt", "three.txt"];
  const receipt = await saveSandboxReviewWithReceipt(state, project, source.baseline, names.map(path => add(path, "proposed")));
  expect(receipt.remainingChanges).toEqual({patchOnly: 0, other: 6, unconfirmed: 0, paths: {pending: ["one.txt", "two.txt"]}});
  expect((await readSandboxReview(state, receipt.changeSetId)).files).toHaveLength(6);
  for (const path of names) await absent(path);
});

test("a failed confirmation after publication is distinct from a pending original and cannot be retried", async () => {
  const source = await stage();
  vi.spyOn(writer, "applyReviewedFile").mockImplementationOnce(async (_proposal, file, starting) => {
    await starting();
    await writeFile(join(project, file.path), file.after!);
    throw new Error("write confirmation unavailable");
  });
  const review = await saveSandboxChanges(state, project, source.baseline,
    [add("uncertain.txt", "published"), add("untouched.txt", "proposed"), add("saved.txt", "saved")]);
  await expect(applySandboxReviewFile(state, review, 0)).rejects.toThrow("write confirmation unavailable");
  await applySandboxReviewFile(state, review, 2);
  expect(await readFile(join(project, "uncertain.txt"), "utf8")).toBe("published");
  await absent("untouched.txt");
  expect((await readSandboxReview(state, review)).files.map(file => file.status)).toEqual(["applying", "pending", "applied"]);
  await expect(applySandboxReviewFile(state, review, 0)).rejects.toThrow("sandbox_review_result_unknown");
});

test("sync cannot adopt a new folder created independently during the command", async () => {
  const source = await stage();
  await mkdir(join(project, "new"));
  await expect(sync(source, [add("new/file.txt", "new")])).rejects.toThrow();
  await absent("new/file.txt");
  expect(await listSandboxReviews(state)).toEqual([]);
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
  const review = await saveSandboxChanges(state, project, source.baseline, [add("fresh.txt", "new")]);
  await expect(applySandboxReviewFile(state, review, 0)).rejects.toThrow();
  await absent("fresh.txt");
  await expect(lstat(join(home, "moved", "fresh.txt"))).rejects.toMatchObject({code: "ENOENT"});
});

test("honors updated Git rules outside the selected project without copying their contents", async () => {
  const metadata = join(home, ".git");
  await Promise.all(["refs", "objects", "info"].map(name => mkdir(join(metadata, name), {recursive: true})));
  await writeFile(join(metadata, "HEAD"), "ref: refs/heads/main\n");
  const exclude = join(metadata, "info", "exclude");
  await writeFile(exclude, "other.result\n");
  const source = await stage();
  expect(source.baseline.ignoreFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  await writeFile(exclude, "hidden.result\n");
  await expect(sync(source, [add("hidden.result", "protected")])).rejects.toThrow("sandbox_sync_ignored");
  await absent("hidden.result");
});

test("cannot publish an omitted name through a Unicode/case alias", async () => {
  await writeFile(join(project, "Café.data"), Buffer.from([0xff, 0]));
  const source = await stage();
  await expect(sync(source, [add("CAFE\u0301.DATA", "text")])).rejects.toThrow("sandbox_review_omitted_path");
  expect(await readFile(join(project, "Café.data"))).toEqual(Buffer.from([0xff, 0]));
});

test("a verified case-only move keeps the file, sibling edits and both path receipts", async () => {
  await writeFile(join(project, "Readme.md"), "original");
  await writeFile(join(project, "other.txt"), "old");
  const original = await lstat(join(project, "Readme.md"), {bigint: true});
  const result = await sync(await stage(), [
    {...add("README.md", "original"), renamedFrom: "Readme.md"},
    {...add("Readme.md", ""), after: null}, add("other.txt", "updated"),
  ]);
  expect(result).toEqual(new Set(["Readme.md", "README.md", "other.txt"]));
  expect((await readdir(project)).sort()).toEqual(["README.md", "other.txt"]);
  expect((await lstat(join(project, "README.md"), {bigint: true})).ino).toBe(original.ino);
  expect(await readFile(join(project, "README.md"), "utf8")).toBe("original");
  expect(await readFile(join(project, "other.txt"), "utf8")).toBe("updated");
});

test("a verified move can also edit the renamed file with the source listed first", async () => {
  await mkdir(join(project, "docs"));
  await writeFile(join(project, "docs/Readme.md"), "old contents");
  await sync(await stage(), [
    {...add("docs/Readme.md", ""), after: null},
    {...add("docs/README.md", "new"), renamedFrom: "docs/Readme.md"},
  ]);
  expect(await readdir(join(project, "docs"))).toEqual(["README.md"]);
  expect(await readFile(join(project, "docs/README.md"), "utf8")).toBe("new");
});

test("a case-only move cannot overwrite a different file that took the destination name", async () => {
  await writeFile(join(project, "Readme.md"), "original");
  const source = await stage();
  await rm(join(project, "Readme.md"));
  await writeFile(join(project, "README.md"), "other file");
  await expect(sync(source, [
    {...add("README.md", "edited"), renamedFrom: "Readme.md"},
    {...add("Readme.md", ""), after: null},
  ])).rejects.toThrow();
  expect(await readFile(join(project, "README.md"), "utf8")).toBe("other file");
});

test("an unpaired rename or an unrelated deletion cannot authorize a filename alias", async () => {
  await writeFile(join(project, "Readme.md"), "original");
  const source = await stage();
  const move = {...add("README.md", "new"), renamedFrom: "Readme.md"};
  const deletion = {...add("Readme.md", ""), after: null};
  await expect(sync(source, [move])).rejects.toThrow("sandbox_review_path");
  await expect(sync(source, [move, {...deletion, removed: true}])).rejects.toThrow("sandbox_review_path");
  await expect(sync(source, [add("README.md", "new"), deletion])).rejects.toThrow("sandbox_review_path");
  expect(await readdir(project)).toEqual(["Readme.md"]);
  expect(await readFile(join(project, "Readme.md"), "utf8")).toBe("original");
});

test("an alias of an original filename cannot resurrect a separately removed file", async () => {
  await writeFile(join(project, "Visible.txt"), "original");
  const source = await stage();
  await rm(join(project, "Visible.txt"));
  await expect(sync(source, [add("VISIBLE.txt", "new")]))
    .rejects.toThrow("sandbox_review_path");
  await absent("VISIBLE.txt");
});

test.skipIf(process.platform === "win32")("a project alias must resolve to the saved canonical location before applying", async () => {
  const {symlink} = await import("node:fs/promises");
  const source = await stage();
  const alias = join(home, "project-alias");
  await symlink(project, alias, "dir");
  await expect(syncWorkspace(alias, source.baseline, [add("result.txt", "new")], undefined, scratch, new AbortController().signal))
    .rejects.toThrow("sandbox_review_source_changed");
  await absent("result.txt");
});

test("only one simultaneous command can create a new file under the same name", async () => {
  const [first, second] = await Promise.all([stage(), stage()]);
  const results = await Promise.allSettled([
    sync(first, [add("main.txt", "first")]),
    sync(second, [add("main.txt", "second")]),
  ]);
  expect(results.map(item => item.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await readFile(join(project, "main.txt"), "utf8")).toBe(results[0].status === "fulfilled" ? "first" : "second");
  expect(await listSandboxReviews(state)).toEqual([]);
});
