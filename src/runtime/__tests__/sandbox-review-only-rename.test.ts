import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { validateReviewedFiles, type Proposal } from "../command-sandbox/review/contracts.js";
import { reviewRoot, withSavedProposal } from "../command-sandbox/review/persistence.js";
import { applySandboxReviewFile, downloadSandboxPatch, readSandboxReview } from "../command-sandbox/review/store.js";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";
import { runtimeProjectRepository } from "../projects/repository.js";

test.each([0, 1])("an older pending rename can be applied through row %i without replaying a completed file", async row => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-review-rename-")));
  onTestFinished(() => rm(root, {recursive: true, force: true}));
  const runtime = join(root, "runtime"), directory = join(root, "project"), scratch = join(root, "scratch");
  const state = join(runtime, "command-sandbox");
  await Promise.all([runtime, directory, scratch].map(path => mkdir(path)));
  const project = await runtimeProjectRepository(runtime).create({id: "demo", name: "Demo", directory, createdAt: new Date().toISOString()});
  const owner = {projectId: project.id, requestId: "task", sessionId: "chat"};
  const access = {assertSessionLive: async () => {}};
  const source = join(directory, "source.txt"), destination = join(directory, "destination.txt");
  await writeFile(source, "original");
  const {baseline} = await stageSandboxWorkspace({sourceRoot: directory, scratchParent: scratch, relativeCwd: ".", stateDir: state});
  const files = validateReviewedFiles(directory, baseline, [
    {path: "source.txt", before: "original", after: null, executable: false},
    {path: "destination.txt", before: null, after: "original", executable: false, renamedFrom: "source.txt"},
    {path: "other.txt", before: null, after: "independent", executable: false},
  ]);
  const legacy: Proposal = {version: 1, nonce: "legacy", createdAt: new Date().toISOString(), sourceRoot: directory,
    rootIdentity: baseline.rootIdentity, ignoreFingerprint: baseline.ignoreFingerprint, automatic: true, backupOwner: owner, files};
  const id = await withSavedProposal(await reviewRoot(state, true), legacy, async id => id);
  await applySandboxReviewFile(state, id, 2, access);
  expect(await readFile(source, "utf8")).toBe("original");
  await expect(readFile(destination)).rejects.toMatchObject({code: "ENOENT"});
  expect(await readFile(join(directory, "other.txt"), "utf8")).toBe("independent");
  const review = await readSandboxReview(state, id);
  expect(review.pendingPatch).toBe(true);
  const patch = await downloadSandboxPatch(state, id);
  expect(patch).toContain("source.txt");
  expect(patch).toContain("destination.txt");
  expect(patch).not.toContain("other.txt");
  expect(review.files.map(file => file.status)).toEqual(["pending", "pending", "applied"]);
  await writeFile(join(directory, "other.txt"), "later edit");
  await applySandboxReviewFile(state, id, row, access);
  expect(await readFile(join(directory, "other.txt"), "utf8")).toBe("later edit");
  expect(await readFile(destination, "utf8")).toBe("original");
  await expect(readFile(source)).rejects.toMatchObject({code: "ENOENT"});
});
