import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test, vi } from "vitest";
import { bindSandboxRequestPaths, resolveSandboxRequest } from "../command-sandbox/request-authority.js";
import { prepareCommandProject } from "../command-sandbox/project-command.js";
import * as nativeRename from "../command-sandbox/review/rename-posix.js";
import * as tracking from "../command-sandbox/review/mac-document-tracking.js";
import * as documentMetadata from "../command-sandbox/review/mac-document-attributes.js";
import { applySandboxReviewFile, listSandboxReviews, readSandboxReview } from "../command-sandbox/review/store.js";

const macTest = test.runIf(process.platform === "darwin");
const execute = promisify(execFile);
const original = "first line\nshared line\nlast line\n";
const appended = original + "new line\n";

async function metadata(file: string) {
  const attributes = (await execute("/usr/bin/xattr", ["-s", file])).stdout.trim().split("\n").filter(Boolean).sort();
  const values = await Promise.all(attributes.map(async name => [
    name, (await execute("/usr/bin/xattr", ["-psx", name, file])).stdout.replace(/\s+/gu, ""),
  ]));
  const { uid, gid, mode, ino } = await stat(file, {bigint: true});
  return { uid, gid, mode, ino, attributes: Object.fromEntries(values) as Record<string, string> };
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-mac-writeback-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "work");
  const runtimeDirectory = join(root, "runtime");
  const scratch = join(root, "scratch");
  const stateDir = join(runtimeDirectory, "command-sandbox");
  await Promise.all([mkdir(directory), mkdir(runtimeDirectory), mkdir(scratch)]);
  const file = join(directory, "note.txt");
  await writeFile(file, original);
  await chmod(file, 0o640);
  await execute("/usr/bin/xattr", ["-w", "com.apple.TextEncoding", "utf-8;134217984", file]);
  const { resolver } = await bindSandboxRequestPaths({
    runtimeDirectory, sessionId: "test", session: { id: "test" }, requestId: "writeback",
    agentWorkDirectory: directory, requestWorkingDirectory: directory, onDispose: onTestFinished,
  });
  async function stage(automatic = true) {
    const grant = await resolveSandboxRequest(resolver, stateDir, ".");
    if (grant.kind !== "project") throw new Error("expected configured work folder");
    return prepareCommandProject(grant.target, { stateDir, agentWorkDir: directory, workspaceDir: directory },
      scratch, automatic, grant.signal, grant);
  }
  async function manualReview() {
    const review = await stage(false);
    const receipt = await review.save(changes(appended), signal());
    expect(receipt.changeSetId).toEqual(expect.any(String));
    return receipt.changeSetId!;
  }
  return { file, stateDir, stage, manualReview };
}

const changes = (after: string) => [{ path: "note.txt", after, executable: false }];
const signal = () => new AbortController().signal;

macTest("publishes edited text while preserving the original file's extended attributes and permissions", async () => {
  const { file, stage } = await fixture();
  const before = await metadata(file);
  const prepared = await stage();
  const result = await prepared.save(changes(appended), signal());
  expect(result).toMatchObject({ appliedFiles: 1 });
  expect(result.changeSetId).toBeUndefined();
  expect(await readFile(file, "utf8")).toBe(appended);
  expect(await metadata(file)).toEqual(before);
});

macTest.each(["before", "during"])("the work folder protects concurrent edits (%s staging)", async when => {
  const { file, stateDir, stage } = await fixture();
  const host = original.replace("shared line", "host change");
  const guest = original.replace("shared line", "guest change");
  if (when === "before") await writeFile(file, host);
  const prepared = await stage();
  if (when === "during") await writeFile(file, host);
  const before = await metadata(file);
  if (when === "during") {
    await expect(prepared.save(changes(guest), signal())).rejects.toThrow("sandbox_sync_original_changed");
    expect(await listSandboxReviews(stateDir)).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(host);
    expect(await metadata(file)).toEqual(before);
    return;
  }
  const result = await prepared.save(changes(guest), signal());
  expect(result.appliedFiles).toBe(1);
  expect(result.changeSetId).toBeUndefined();
  expect(await listSandboxReviews(stateDir)).toEqual([]);
  expect(await readFile(file, "utf8")).toBe(guest);
  expect(await metadata(file)).toEqual(before);
});

macTest.each(["before", "during"])("automatic writes preserve unknown attributes set %s staging", async when => {
  const { file, stateDir, stage } = await fixture();
  const annotate = () => execute("/usr/bin/xattr", ["-w", "org.abot.writeback.test", "fixture", file]);
  if (when === "before") await annotate();
  const prepared = await stage();
  if (when === "during") await annotate();
  const before = await metadata(file);
  if (when === "during") {
    await expect(prepared.save(changes(appended), signal())).rejects.toThrow("sandbox_sync_original_changed");
    expect(await listSandboxReviews(stateDir)).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await metadata(file)).toEqual(before);
    return;
  }
  const result = await prepared.save(changes(appended), signal());
  expect(result.appliedFiles).toBe(1);
  expect(result.changeSetId).toBeUndefined();
  expect(await listSandboxReviews(stateDir)).toEqual([]);
  expect(await readFile(file, "utf8")).toBe(appended);
  expect(await metadata(file)).toEqual(before);
});

macTest("explicit review retains a downloadable edit when an attribute cannot be verified", async () => {
  const { file, stateDir, manualReview } = await fixture();
  await execute("/usr/bin/xattr", ["-w", "org.abot.writeback.test", "fixture", file]);
  const before = await metadata(file);
  const id = await manualReview();
  await expect(applySandboxReviewFile(stateDir, id, 0)).rejects.toThrow();
  const review = await readSandboxReview(stateDir, id);
  expect(review.files).toMatchObject([{ status: "patch-only", before: original, after: appended }]);
  expect(await readFile(file, "utf8")).toBe(original);
  expect(await metadata(file)).toEqual(before);
});

macTest.each(["attributes", "content", "path", "permissions"] as const)(
  "manual review prevents a second append when the published %s cannot be verified",
  async (change) => {
    const { file, stateDir, manualReview } = await fixture();
    const reviewId = await manualReview();
    const publish = nativeRename.renamePosixReviewedFile;
    const observed = vi.spyOn(nativeRename, "renamePosixReviewedFile").mockImplementationOnce(async (...args) => {
      const committed = await publish(...args);
      if (committed) {
        if (change === "attributes") await execute("/usr/bin/xattr", ["-w", "com.apple.TextEncoding", "UTF-8", file]);
        if (change === "content") await writeFile(file, appended.replace("first", "other"));
        if (change === "path") {
          await rename(file, file + ".previous");
          await writeFile(file, appended);
        }
        if (change === "permissions") await chmod(file, 0o600);
      }
      return committed;
    });
    try {
      await expect(applySandboxReviewFile(stateDir, reviewId, 0)).rejects.toThrow();
      expect(observed).toHaveBeenCalledOnce();
      const review = await readSandboxReview(stateDir, reviewId);
      expect(review.files).toMatchObject([{status: "applying", before: original, after: appended}]);
      await expect(applySandboxReviewFile(stateDir, reviewId, 0)).rejects.toThrow("sandbox_review_result_unknown");
      expect(await readFile(file, "utf8")).toBe(change === "content" ? appended.replace("first", "other") : appended);
    } finally { observed.mockRestore(); }
  },
);

macTest.each(["source", "staged", "published"] as const)(
  "manual review withholds success for different pathname and descriptor views of the %s file",
  async (phase) => {
    const {file, stateDir, manualReview} = await fixture();
    const reviewId = await manualReview();
    const originalInode = (await stat(file, {bigint: true})).ino;
    let affected = false;
    const observe = documentMetadata.macDocumentAttributes;
    const spy = vi.spyOn(documentMetadata, "macDocumentAttributes").mockImplementation(async (handle, signal, path) => {
      const values = await observe(handle, signal, path);
      if (!path) return values;
      const inode = (await handle.stat({bigint: true})).ino;
      const subject = path === file ? (inode === originalInode ? "source" : "published") : "staged";
      if (subject === phase) {
        affected = true;
        values.set("com.apple.TextEncoding", Buffer.from("UTF-8").toString("hex"));
      }
      return values;
    });
    try {
      await expect(applySandboxReviewFile(stateDir, reviewId, 0)).rejects.toThrow();
      expect(affected).toBe(true);
      const review = await readSandboxReview(stateDir, reviewId);
      expect(review.files).toMatchObject([{status: phase === "published" ? "applying" : "pending"}]);
      expect(await readFile(file, "utf8")).toBe(phase === "published" ? appended : original);
      if (phase === "published") {
        await expect(applySandboxReviewFile(stateDir, reviewId, 0)).rejects.toThrow("sandbox_review_result_unknown");
      }
    } finally { spy.mockRestore(); }
  },
);

macTest("the guard refuses a tracked destination receipt on an ordinary untracked file", async () => {
  const {file} = await fixture();
  const source = await open(file, "r");
  const directory = await open(dirname(file), "r");
  try {
    expect(await tracking.inspectMacDocumentTracking(source, file)).toBeNull();
    const otherPath = join(dirname(file), "other.txt");
    await writeFile(otherPath, "replacement");
    await expect(tracking.inspectMacDocumentTracking(source, otherPath)).rejects.toThrow("sandbox_review_metadata_unverified");
    const renamed = await nativeRename.renamePosixReviewedFile(directory.fd, directory.fd, "other.txt", basename(file),
      false, async () => {}, undefined, "guard-document", 12345);
    expect(renamed).toBe(false);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await readFile(otherPath, "utf8")).toBe("replacement");
  } finally { await directory.close(); await source.close(); }
});

macTest.each([
  {outcome: "lost tracking", observedId: null},
  {outcome: "a different document ID", observedId: 12346},
])("manual review leaves a completed rename unconfirmed after observing $outcome", async ({observedId}) => {
  const {file, stateDir, manualReview} = await fixture();
  const id = await manualReview();
  const originalId = 12345;
  const originalInode = (await stat(file, {bigint: true})).ino;
  // Simulate tracked observations at the native boundary; the disposable file stays untracked.
  // Keep the actual rename, post-publication reopen, byte check and durable review state.
  const lookup = vi.spyOn(tracking, "inspectMacDocumentTracking").mockImplementation(async (handle) =>
    (await handle.stat({bigint: true})).ino === originalInode ? originalId : observedId);
  const plain = documentMetadata.requirePlainMacPermissions;
  const permissions = vi.spyOn(documentMetadata, "requirePlainMacPermissions").mockImplementation((path, kind, signal) =>
    plain(path, kind, signal));
  const publish = nativeRename.renamePosixReviewedFile;
  let committed = false;
  const native = vi.spyOn(nativeRename, "renamePosixReviewedFile").mockImplementationOnce(async (...args) => {
    expect(args[8]).toBe(originalId);
    args[8] = null; // Run the genuine guard against the underlying untracked fixture.
    committed = await publish(...args);
    return committed;
  });
  try {
    await expect(applySandboxReviewFile(stateDir, id, 0)).rejects.toThrow();
    expect(committed).toBe(true);
    expect(await readFile(file, "utf8")).toBe(appended);
    expect((await readSandboxReview(stateDir, id)).files).toMatchObject([{status: "applying"}]);
    await expect(applySandboxReviewFile(stateDir, id, 0)).rejects.toThrow("sandbox_review_result_unknown");
  } finally { native.mockRestore(); permissions.mockRestore(); lookup.mockRestore(); }
});
