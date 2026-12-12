import { execFile } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { readObservedRegularFile } from "../../plugin-sdk/files.js";
import { fileStatVersion } from "../../shared/file-stat-version.js";
import { retainedCheckpointIds } from "../project-checkpoints/retention.js";
import { readProjectFileState } from "../../shared/project-files/file-state.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { captureProjectCheckpoint } from "../project-checkpoints/capture.js";
import { checkpointLimits } from "../project-checkpoints/contracts.js";
import { canonicalCheckpointProtectedPaths, prepareCheckpointFileReads, readCheckpointWorktreeFile } from "../project-checkpoints/eligibility.js";
import { listProjectCheckpoints, readProjectCheckpoint, saveProjectCheckpoint } from "../project-checkpoints/store.js";

async function fixture(subdirectory = "") {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "abot-checkpoint-test-")));
  onTestFinished(() => rm(temporary, {recursive: true, force: true}));
  const repository = join(temporary, "repository"), runtimeDir = join(temporary, "state");
  const directory = join(repository, subdirectory);
  await mkdir(directory, {recursive: true});
  const project = {id: "fixture-project", name: "Project", directory};
  await runtimeProjectRepository(runtimeDir).create({...project, createdAt: new Date().toISOString()});
  const git = async (...args: string[]) => (await promisify(execFile)("git", ["-c", "user.email=fixture@example.test",
    "-c", "user.name=fixture", ...args], {cwd: repository})).stdout;
  await git("init", "-q");
  const input = {project, runtimeDir, sessionId: "chat", requestId: "turn-one"};
  const write = async (path: string, bytes: string | Buffer) => {
    await mkdir(dirname(join(directory, path)), {recursive: true});
    await writeFile(join(directory, path), bytes);
  };
  const saved = async () => {
    const summary = await captureProjectCheckpoint(input);
    return readProjectCheckpoint(runtimeDir, project, input.sessionId, summary!.id);
  };
  return {temporary, repository, directory, runtimeDir, project, input, git, write, saved};
}

it("captures raw staged-plus-unstaged, clean, untracked and missing files within the selected Git subfolder", async () => {
  const f = await fixture("nested");
  await f.write("calibration.dat", "base");
  await f.write("removed.txt", "base");
  await f.write("clean.txt", "keep");
  await writeFile(join(f.repository, "outside.txt"), "outside");
  await f.git("add", "."); await f.git("commit", "-qm", "base");
  await f.write("calibration.dat", "staged bytes"); await f.git("add", "nested/calibration.dat");
  const before = Buffer.from([65, 0, 255, 13, 10]);
  await f.write("calibration.dat", before); await f.write("new.txt", "new\r\n");
  await rm(join(f.directory, "removed.txt"));
  const index = await readFile(join(f.repository, ".git", "index"));
  const [point, concurrent] = await Promise.all([f.saved(), f.saved()]);
  expect(concurrent).toEqual(point);
  expect(point).toMatchObject({status: "complete", fileCount: 4, skipped: 0});
  expect(point.files).toEqual(expect.arrayContaining([
    expect.objectContaining({kind: "file", path: "calibration.dat", bytes: before.toString("base64")}),
    expect.objectContaining({kind: "file", path: "clean.txt"}),
    expect.objectContaining({kind: "file", path: "new.txt", bytes: Buffer.from("new\r\n").toString("base64")}),
    {kind: "missing", path: "removed.txt"},
  ]));
  await f.write("calibration.dat", "later");
  expect(await f.saved()).toEqual(point);
  expect(await readFile(join(f.repository, ".git", "index"))).toEqual(index);
  expect(await listProjectCheckpoints(f.runtimeDir, f.project, "other-chat")).toEqual([]);
  await expect(readProjectCheckpoint(f.runtimeDir, f.project, "other-chat", point.id)).rejects.toThrow();
});

it("skips private content and configured locations, tracked ignore matches, special files and Git links", async () => {
  const f = await fixture();
  await f.write("ok.txt", "public");
  await f.write(".gitignore", "ignored.*\n");
  await f.write("ignored.tracked", "ignore");
  await f.git("add", "-f", "ignored.tracked");
  await f.write("ignored.untracked", "ignore");
  await f.write(".env.dev", "never stored");
  await f.write("innocent.txt", "CLIENT_PASSWORD=keep-this-private");
  const utf16 = Buffer.from("\ufeffCLIENT_PASSWORD=keep-this-private", "utf16le");
  await f.write("ordinary-le.txt", utf16); await f.write("ordinary-be.txt", Buffer.from(utf16).swap16());
  await f.write("runtime-settings/custom", "private config");
  await f.write("oversized.dat", Buffer.alloc(checkpointLimits.fileBytes + 1));
  await f.git("add", "ok.txt"); await f.git("commit", "-qm", "base");
  const head = (await f.git("rev-parse", "HEAD")).trim();
  await f.git("update-index", "--add", "--cacheinfo", "160000," + head + ",linked-repository");
  if (process.platform !== "win32") {
    await symlink(join(f.directory, "ok.txt"), join(f.directory, "sym"));
    await link(join(f.directory, "innocent.txt"), join(f.directory, "linked-file"));
  }
  const input = {...f.input, protectedPaths: [join(f.directory, "runtime-settings")]};
  const summary = await captureProjectCheckpoint(input);
  const point = await readProjectCheckpoint(f.runtimeDir, f.project, input.sessionId, summary!.id);
  expect(point.status).toBe("partial");
  expect(point.files.map(file => file.path).sort()).toEqual([".gitignore", "ok.txt"]);
  expect(JSON.stringify(point)).not.toContain("innocent.txt");
  expect(await readCheckpointWorktreeFile(input, "linked-repository")).toEqual({kind: "skipped"});
  expect(await readCheckpointWorktreeFile(input, "linked-repository/other")).toEqual({kind: "skipped"});
  expect(await readCheckpointWorktreeFile(input, "ignored.tracked")).toEqual({kind: "skipped"});
  expect(await readCheckpointWorktreeFile(input, "ordinary-le.txt")).toEqual({kind: "skipped"});
  expect(await readCheckpointWorktreeFile(input, "ordinary-be.txt")).toEqual({kind: "skipped"});
  const onDevice = (await lstat(f.directory, {bigint: true})).dev;
  expect((await readProjectFileState(f.directory, "ok.txt", onDevice + 1n)).kind).toBe("unsupported");
});

it("evicts expired points and orphaned stages under the private store lock", async () => {
  const f = await fixture();
  await f.write("ordinary", "data");
  const point = await f.saved();
  const root = join(f.runtimeDir, "project-checkpoints");
  if (process.platform !== "win32") expect((await lstat(root)).mode & 0o077).toBe(0);
  const stage = join(root, ".pending-123abc");
  await mkdir(stage);
  await writeFile(join(stage, "point.json"), "interrupted");
  const retired = join(root, ".retired-" + "a".repeat(64));
  await mkdir(retired); await writeFile(join(retired, "partial"), "interrupted retirement");
  const {checkpointId} = await import("../project-checkpoints/store.js");
  for (let index = 0; index < checkpointLimits.points + 1; index++) {
    const requestId = "new-" + index;
    await saveProjectCheckpoint(f.runtimeDir, {...point, requestId, id: checkpointId(point.projectId, point.sessionId, requestId),
      createdAt: new Date(Date.now() + index + 10).toISOString()});
  }
  const points = await listProjectCheckpoints(f.runtimeDir, f.project, f.input.sessionId);
  expect(points).toHaveLength(checkpointLimits.points);
  expect(points.some(item => item.id === point.id)).toBe(false);
  await expect(lstat(stage)).rejects.toMatchObject({code: "ENOENT"});
  await expect(lstat(retired)).rejects.toMatchObject({code: "ENOENT"});
  const expired = {...point, createdAt: new Date(Date.now() - checkpointLimits.ageMs - 1000).toISOString()};
  await saveProjectCheckpoint(f.runtimeDir, expired);
  expect(await listProjectCheckpoints(f.runtimeDir, f.project, f.input.sessionId)).toHaveLength(checkpointLimits.points);
  await expect(readProjectCheckpoint(f.runtimeDir, f.project, f.input.sessionId, expired.id)).rejects.toThrow();
});

it("rejects a read when the opened file differs from its eligibility observation", async () => {
  const f = await fixture();
  await f.write("checked", "before");
  const path = join(f.directory, "checked");
  const version = fileStatVersion(await lstat(path, {bigint: true}));
  await rm(path);
  await f.write("checked", "different");
  expect(await readObservedRegularFile(path, {rootPath: f.directory, maxBytes: 128}, opened => fileStatVersion(opened) === version))
    .toEqual({ok: false, reason: "changed_during_read"});
});

it.skipIf(process.platform === "win32")("excludes lexical and canonical configured paths, including missing leaves", async () => {
  const f = await fixture();
  await mkdir(join(f.directory, "folder"));
  const alias = join(f.temporary, "settings-link");
  await symlink(join(f.directory, "folder"), alias);
  const protectedPaths = await canonicalCheckpointProtectedPaths(f.runtimeDir, [join(alias, "later.txt")]);
  expect(protectedPaths).toEqual(expect.arrayContaining([join(alias, "later.txt"), join(f.directory, "folder", "later.txt")]));
});

it("accounts for stored bytes across projects and evicts the oldest contiguous history", () => {
  const createdAt = new Date().toISOString();
  const sizes = [60, 55, 20, 8].map((mb, index) => ({id: String(index), createdAt, storedBytes: mb * 1024 * 1024}));
  expect([...retainedCheckpointIds(sizes, Date.now())]).toEqual(["0", "1"]);
});

it.skipIf(process.platform === "win32")("preserves unrelated changes when a tracked directory becomes a symbolic link", async () => {
  const f = await fixture();
  await f.write("calibration", "base"); await f.write("sub/value", "base");
  await f.git("add", "."); await f.git("commit", "-qm", "base");
  await rename(join(f.directory, "sub"), join(f.temporary, "moved"));
  await symlink(join(f.temporary, "moved"), join(f.directory, "sub"));
  await f.write("calibration", "locally tuned");
  const point = await f.saved();
  expect(point.status).toBe("partial");
  expect(point.files).toEqual([expect.objectContaining({path: "calibration", bytes: Buffer.from("locally tuned").toString("base64")})]);
  const read = await prepareCheckpointFileReads(f.input, ["calibration", "sub/value"]);
  expect((await read("calibration")).kind).toBe("file");
  expect(await read("sub/value")).toEqual({kind: "skipped"});
});
