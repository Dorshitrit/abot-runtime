import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { capturedIdentity } from "../command-sandbox/workspace/contracts.js";
import { applyReviewedFile } from "../command-sandbox/review/apply.js";
import { digest, downloadOnlyReason, type Proposal, type ReviewedFile } from "../command-sandbox/review/contracts.js";
import { applyReviewedRename, SandboxRenameNotCommittedError } from "../command-sandbox/review/rename.js";
import { renamePosixReviewedFile } from "../command-sandbox/review/rename-posix.js";

async function fixture(next = "target/new.txt") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-reviewed-rename-")));
  onTestFinished(() => rm(root, {force: true, recursive: true}));
  const bytes = "reviewed original", from = join(root, "original.txt"), to = join(root, next);
  const targetDirectory = dirname(to);
  await mkdir(targetDirectory, { recursive: true });
  await writeFile(from, bytes, {mode: 0o754});
  const observed = capturedIdentity(await lstat(from, {bigint: true}));
  const rootIdentity = capturedIdentity(await lstat(root, {bigint: true}));
  const source: ReviewedFile = {path: "original.txt", before: bytes, after: null, executable: false,
    parent: rootIdentity, original: {...observed, sha256: digest(bytes)}};
  const destination: ReviewedFile = {path: next, renamedFrom: source.path, before: null, after: bytes,
    parent: capturedIdentity(await lstat(targetDirectory, {bigint: true})), original: null, executable: Boolean(observed.mode & 0o111)};
  const proposal: Proposal = {version: 1, nonce: "test", createdAt: "", sourceRoot: root, rootIdentity,
    files: [source, destination], backupOwner: {projectId: "test", sessionId: "test", requestId: "test"}};
  return {root, to, from, bytes, observed, source, proposal, perform: (backup: () => Promise<void>) => applyReviewedRename(proposal, source, destination, backup)};
}

test("moves a file across held directories without recreating it", async () => {
  const f = await fixture();
  await f.perform(async () => {});
  expect(await readdir(f.root)).toEqual(["target"]);
  const moved = capturedIdentity(await lstat(f.to, {bigint: true}));
  expect([moved.device, moved.inode, moved.mode]).toEqual([f.observed.device, f.observed.inode, f.observed.mode]);
});

test("changes the spelling of a filename and keeps the original identity", async () => {
  const f = await fixture("Original.txt");
  await f.perform(async () => {});
  expect(await readdir(f.root)).toEqual(["Original.txt"]);
  expect(capturedIdentity(await lstat(f.to, {bigint: true})).inode).toBe(f.observed.inode);
});

test.each(["source", "destination"])("a change to the %s during backup refuses the move before native publication", async target => {
  const f = await fixture();
  const edited = target === "source" ? f.from : f.to;
  await expect(f.perform(() => writeFile(edited, "newer"))).rejects.toBeInstanceOf(SandboxRenameNotCommittedError);
  expect(await readFile(f.from, "utf8")).toBe(target === "source" ? "newer" : f.bytes);
  if (target === "source") await expect(lstat(f.to)).rejects.toMatchObject({code: "ENOENT"});
  else expect(await readFile(f.to, "utf8")).toBe("newer");
});

test.skipIf(process.platform === "win32")("the native exclusive rename preserves a destination created at submission", async () => {
  const f = await fixture();
  const from = await open(f.root, "r"), to = await open(dirname(f.to), "r");
  try {
    expect(await renamePosixReviewedFile(from.fd, to.fd, "original.txt", "new.txt", true, () => writeFile(f.to, "last-second"))).toBe(false);
    expect(await readFile(f.from, "utf8")).toBe(f.bytes);
    expect(await readFile(f.to, "utf8")).toBe("last-second");
  } finally { await Promise.all([from.close(), to.close()]); }
});


test("an executable-bit difference stays out of the folder unless the folder stores no such bit", async () => {
  const f = await fixture();
  const edit: ReviewedFile = {...f.source, after: "edited", executable: !(f.observed.mode & 0o111)};
  const proposal = {...f.proposal, files: [edit]};
  expect(downloadOnlyReason(edit, proposal)).toEqual(expect.any(String));
  expect(downloadOnlyReason(edit, {...proposal, executableBitUnheld: true})).toBeUndefined();
});

test("a change after backup preserves the edited original during deletion", async () => {
  const f = await fixture();
  const deletion: ReviewedFile = {...f.source, removed: true};
  await expect(applyReviewedFile({...f.proposal, files: [deletion]}, deletion, () => writeFile(f.from, "edited"))).rejects.toThrow();
  expect(await readFile(f.from, "utf8")).toBe("edited");
});
