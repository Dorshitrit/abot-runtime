import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DirectoryAuthorityError } from "../../shared/directory-authority/errors.js";
import * as authority from "../../shared/directory-authority/task.js";
import * as reviewApply from "../command-sandbox/review/apply.js";
import * as macAttributes from "../command-sandbox/review/mac-document-attributes.js";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";
import { applySandboxReviewFile, discardSandboxReview, downloadSandboxPatch, listSandboxReviews,
  readSandboxReview, saveSandboxChanges } from "../command-sandbox/review/store.js";
import type { ReviewChange } from "../command-sandbox/review/contracts.js";

let root: string, project: string, scratch: string, state: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "abot-sandbox-review-")));
  project = join(root, "project"); scratch = join(root, "staging"); state = join(root, "state");
  await Promise.all([mkdir(project), mkdir(scratch)]);
});
afterEach(async () => { await rm(root, {recursive: true, force: true}); });
async function save(changes: ReviewChange[]) {
  const snapshot = await stageSandboxWorkspace({sourceRoot: project, relativeCwd: ".", scratchParent: scratch, stateDir: state});
  try { return await saveSandboxChanges(state, project, snapshot.baseline, changes); }
  finally { await snapshot.dispose(); }
}
const addition = (path: string, after: string): ReviewChange => ({path, before: null, after, executable: false});

test("saves private immutable before/after and applies only an explicitly selected new file", async () => {
  const id = await save([addition("one.txt", "one"), addition("two.txt", "two")]);
  expect(await listSandboxReviews(state)).toMatchObject([{id, count: 2}]);
  expect(await readSandboxReview(state, id)).toMatchObject({files: [{status:"pending"}, {status:"pending"}]});
  await expect(lstat(join(project, "one.txt"))).rejects.toMatchObject({code: "ENOENT"});
  await applySandboxReviewFile(state, id, 0);
  await applySandboxReviewFile(state, id, 0);
  expect(await readFile(join(project, "one.txt"), "utf8")).toBe("one");
  await expect(lstat(join(project, "two.txt"))).rejects.toMatchObject({code: "ENOENT"});
  expect((await readSandboxReview(state, id)).files[0].status).toBe("applied");
  await discardSandboxReview(state, id);
  expect(await listSandboxReviews(state)).toEqual([]);
  expect(await readFile(join(project, "one.txt"), "utf8")).toBe("one");
});

test("refuses an independently created target, exchanged project, omitted input and forged version", async () => {
  await writeFile(join(project, "original.txt"), "old");
  await writeFile(join(project, "omitted.bin"), Buffer.from([0, 255]));
  await expect(save([addition("omitted.bin", "different")])).rejects.toThrow();
  await expect(save([addition("../outside", "unsafe")])).rejects.toThrow();
  await expect(save([addition("original.txt", "new")])).rejects.toThrow();
  const id = await save([addition("other.txt", "proposed")]);
  await writeFile(join(project, "other.txt"), "local");
  await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow();
  expect(await readFile(join(project, "other.txt"), "utf8")).toBe("local");
  await rename(project, join(root, "old-project"));
  await mkdir(project);
  await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow();
  await expect(lstat(join(project, "other.txt"))).rejects.toMatchObject({code: "ENOENT"});
});

test("downloads a git-applicable patch with additions, deletions, executable changes and exact line endings", async () => {
  const before = "\ufeffbefore\r\nlast", after = "\ufeffafter\r\nnew last";
  await writeFile(join(project, "existing.txt"), before); await writeFile(join(project, "gone.txt"), "delete me");
  await writeFile(join(project, "mode.txt"), "unchanged\n");
  const changes: ReviewChange[] = [{path: "existing.txt", before, after, executable: false},
    {path: "gone.txt", before: "delete me", after: null, executable: false},
    {path: "mode.txt", before: "unchanged\n", after: "unchanged\n", executable: true},
    addition("new dir/עברית.txt", "without newline"), addition("empty.txt", "")];
  const id = await save(changes);
  const patch = await downloadSandboxPatch(state, id);
  expect(patch).toContain("old mode 100644\nnew mode 100755\n");
  expect(patch).toContain("\\ No newline at end of file\n");
  expect(patch).toContain("--- /dev/null\n");
  expect(patch).toContain("+++ /dev/null\n");
  expect((await readSandboxReview(state, id)).files[1].downloadOnly).toBeTruthy();
  const patchFile = join(root, "review.patch"); await writeFile(patchFile, patch);
  await promisify(execFile)("git", ["-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", patchFile], {cwd: project});
  expect(await readFile(join(project, "existing.txt"), "utf8")).toBe(after);
  expect(await readFile(join(project, "new dir", "עברית.txt"), "utf8")).toBe("without newline");
  expect(await readFile(join(project, "empty.txt"), "utf8")).toBe("");
  await expect(lstat(join(project, "gone.txt"))).rejects.toMatchObject({code: "ENOENT"});
  if (process.platform !== "win32") expect((await lstat(join(project, "mode.txt"))).mode & 0o100).toBeTruthy();
});

test("detects tampering with the saved proposal before any project write", async () => {
  const id = await save([addition("target.txt", "reviewed")]);
  const file = join(state, "reviews", id, "proposal.json");
  await chmod(file, 0o600);
  await writeFile(file, (await readFile(file, "utf8")).replace("reviewed", "changed"));
  await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow("sandbox_review_store");
  await expect(lstat(join(project, "target.txt"))).rejects.toMatchObject({code: "ENOENT"});
});

test("applies ordinary text updates after rechecking the saved original", async () => {
  await writeFile(join(project, "source.txt"), "original", {mode: 0o600});
  const file = join(project, "source.txt");
  const appleProvenance = async () => {
    if (process.platform !== "darwin") return null;
    const run = promisify(execFile);
    const names = (await run("/usr/bin/xattr", ["-s", file])).stdout.trimEnd().split("\n");
    return names.includes("com.apple.provenance") ? (await run("/usr/bin/xattr", ["-psx", "com.apple.provenance", file])).stdout : null;
  };
  const previousProvenance = await appleProvenance();
  const id = await save([{path: "source.txt", before: "original", after: "reviewed", executable: false}]);
  await applySandboxReviewFile(state, id, 0);
  expect(await readFile(file, "utf8")).toBe("reviewed");
  expect((await appleProvenance()) === previousProvenance).toBe(true);
  const stale = await save([{path: "source.txt", before: "reviewed", after: "later", executable: false}]);
  await writeFile(join(project, "source.txt"), "external update");
  await expect(applySandboxReviewFile(state, stale, 0)).rejects.toThrow();
  expect(await readFile(join(project, "source.txt"), "utf8")).toBe("external update");
});

test.runIf(process.platform === "darwin").each(["attribute", "quarantine", "ACL"] as const)(
  "keeps the original and offers a patch for a macOS %s", async kind => {
    const path = join(project, "annotated.txt"), run = promisify(execFile);
    await writeFile(path, "old", {mode: 0o600});
    if (kind === "attribute") await run("/usr/bin/xattr", ["-w", "org.abot.review fixture", "synthetic", path]);
    else if (kind === "quarantine") await run("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;00000000;ABot QA;", path]);
    else await run("/bin/chmod", ["+a", "everyone deny execute", path]);
    const id = await save([{path: "annotated.txt", before: "old", after: "new", executable: false}]);
    expect((await readSandboxReview(state, id, 0)).files[0].downloadOnly).toBeTruthy();
    await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow("sandbox_review_metadata");
    expect(await readdir(project)).toEqual(["annotated.txt"]);
    expect(await readFile(path, "utf8")).toBe("old");
    expect((await readSandboxReview(state, id)).files[0].status).toBe("patch-only");
    expect(await downloadSandboxPatch(state, id)).toContain("+new");
  },
);

test.runIf(process.platform === "darwin")("an inconclusive metadata inspection leaves the unchanged proposal retryable", async () => {
  const path = join(project, "original.txt");
  await writeFile(path, "old");
  const id = await save([{path: "original.txt", before: "old", after: "new", executable: false}]);
  const observer = vi.spyOn(authority, "runDirectoryAuthorityTask").mockRejectedValueOnce(
    new DirectoryAuthorityError("sandbox_review_metadata", "sandbox_review_metadata"));
  try {
    await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow("sandbox_review_metadata");
    expect(await readFile(path, "utf8")).toBe("old");
    expect((await readSandboxReview(state, id)).files[0].status).toBe("pending");
  } finally { observer.mockRestore(); }
  await applySandboxReviewFile(state, id, 0);
  expect(await readFile(path, "utf8")).toBe("new");
});

test("records a conclusive pre-publication metadata mismatch as patch-only", async () => {
  await writeFile(join(project, "original.txt"), "old");
  const id = await save([{path: "original.txt", before: "old", after: "new", executable: false}]);
  const writer = vi.spyOn(reviewApply, "applyReviewedFile").mockImplementationOnce(async (_proposal, _file, starting) => {
    await starting();
    throw new DirectoryAuthorityError("sandbox_review_metadata", "sandbox_review_metadata");
  });
  try {
    await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow("sandbox_review_metadata");
    expect((await readSandboxReview(state, id)).files[0]).toMatchObject({status: "patch-only", downloadOnly: expect.any(String)});
    await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow("sandbox_review_metadata");
    expect(writer).toHaveBeenCalledTimes(1);
    expect(await readFile(join(project, "original.txt"), "utf8")).toBe("old");
  } finally { writer.mockRestore(); }
});

test.runIf(process.platform === "darwin").each(["supported", "encoding", "parent"] as const)(
  "review screens offer the same action as writeback for a %s macOS document", async kind => {
    const file = join(project, "document.txt");
    await writeFile(file, "original");
    await promisify(execFile)("/usr/bin/xattr", ["-w", "com.apple.TextEncoding", kind === "encoding" ? "utf-16" : "utf-8", file]);
    if (kind === "parent") await chmod(project, 0o775);
    const id = await save([{path: "document.txt", before: "original", after: "edited", executable: false}]);
    const detail = await readSandboxReview(state, id, 0);
    const card = await readSandboxReview(state, id, {id: "fixture", directory: project, signal: new AbortController().signal});
    for (const review of [detail, card]) {
      expect(review.files[0].status).toBe("pending");
      expect(Boolean(review.files[0].downloadOnly)).toBe(kind !== "supported");
    }
    expect(await readdir(project)).toEqual(["document.txt"]);
    if (kind === "supported") {
      await applySandboxReviewFile(state, id, 0);
      expect(await readFile(file, "utf8")).toBe("edited");
    } else {
      await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow("sandbox_review_metadata");
      expect((await readSandboxReview(state, id)).files[0].status).toBe("patch-only");
      expect(await readFile(file, "utf8")).toBe("original");
    }
  },
);

test.runIf(process.platform === "darwin")("an unavailable macOS document observer leaves a review retryable", async () => {
  const file = join(project, "document.txt");
  await writeFile(file, "original");
  await promisify(execFile)("/usr/bin/xattr", ["-w", "com.apple.TextEncoding", "utf-8", file]);
  const id = await save([{path: "document.txt", before: "original", after: "edited", executable: false}]);
  const observer = vi.spyOn(macAttributes, "inspectMacDocumentEncoding").mockRejectedValueOnce(new Error("sandbox_review_metadata_unverified"));
  const copy = vi.spyOn(macAttributes, "copyMacDocumentAttributes").mockRejectedValueOnce(new Error("sandbox_review_metadata_unverified"));
  try {
    expect((await readSandboxReview(state, id, 0)).files[0].downloadOnly).toBeUndefined();
    await expect(applySandboxReviewFile(state, id, 0)).rejects.toThrow("sandbox_review_metadata_unverified");
    expect((await readSandboxReview(state, id)).files[0].status).toBe("pending");
    expect(await readFile(file, "utf8")).toBe("original");
  } finally { observer.mockRestore(); copy.mockRestore(); }
  await applySandboxReviewFile(state, id, 0);
  expect(await readFile(file, "utf8")).toBe("edited");
});
