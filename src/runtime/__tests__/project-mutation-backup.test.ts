import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { readCheckpointWorktreeFile } from "../project-checkpoints/eligibility.js";
import { checkpointLimits } from "../project-checkpoints/contracts.js";
import { saveProjectMutationBackup } from "../project-checkpoints/mutation-backup.js";
import { listProjectCheckpoints, readProjectCheckpoint } from "../project-checkpoints/store.js";
import { runtimeProjectRepository } from "../projects/repository.js";

async function fixture(git = false) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "abot-mutation-backup-")));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const directory = join(base, "project"), runtimeDir = join(base, "runtime");
  await mkdir(directory);
  const project = { id: "test-project", name: "Project", directory };
  await runtimeProjectRepository(runtimeDir).create({ ...project, createdAt: new Date().toISOString() });
  if (git) await promisify(execFile)("git", ["init", "-q"], { cwd: directory });
  const path = "calibration.bin";
  const input = { project, runtimeDir, sessionId: "test-session", requestId: "test-turn", path,
    assertSessionLive: async () => {} };
  const write = (data: Buffer | string) => writeFile(join(directory, path), data);
  const save = (data: Buffer | string, extra?: Partial<typeof input>) => saveProjectMutationBackup({
    ...input, ...extra, expectedSha256: createHash("sha256").update(data).digest("hex"),
  });
  const load = (id: string) => readProjectCheckpoint(runtimeDir, project, input.sessionId, id);
  const points = () => listProjectCheckpoints(runtimeDir, project, input.sessionId);
  return { directory, input, write, save, load, points };
}

it.each([false, true])("preserves both exact preimages from one turn (Git project: %s)", async git => {
  const f = await fixture(git);
  const original = Buffer.from([255, 254, 97, 0, 13, 10]), later = Buffer.from("newer user edits");
  await f.write(original);
  const first = await f.save(original);
  await f.write(later);
  const second = await f.save(later);
  expect((await f.points()).map(p => p.id).sort()).toEqual([first.id, second.id].sort());
  for (const [id, bytes] of [[first.id, original], [second.id, later]] as const) {
    expect(await f.load(id)).toMatchObject({ requestId: f.input.requestId, fileCount: 1,
      files: [{ kind: "file", path: f.input.path, bytes: bytes.toString("base64") }] });
  }
  await rm(join(f.directory, f.input.path));
  expect(await readCheckpointWorktreeFile(f.input, f.input.path)).toEqual({ kind: "missing", path: f.input.path, version: "missing" });
});

it("rejects an ineligible standalone target, a stale preimage and a concurrent change during publication", async () => {
  const f = await fixture();
  await f.write("original");
  await expect(f.save("different")).rejects.toThrow("project_checkpoint_file_changed");
  await writeFile(join(f.directory, ".gitignore"), "*.bin\n");
  await expect(f.save("original")).rejects.toThrow("project_checkpoint_file_unavailable");
  await rm(join(f.directory, ".gitignore"));
  await expect(f.save("original", { assertSessionLive: () => f.write("user changed it") }))
    .rejects.toThrow("project_checkpoint_file_changed");
  expect(await readFile(join(f.directory, f.input.path), "utf8")).toBe("user changed it");
  expect(await f.points()).toEqual([]);
});

it("never admits an oversized file or an unpersisted backup", async () => {
  const f = await fixture();
  const original = Buffer.alloc(checkpointLimits.fileBytes + 1, 65);
  await f.write(original);
  await expect(f.save(original)).rejects.toThrow("project_checkpoint_file_unavailable");
  expect((await readFile(join(f.directory, f.input.path))).equals(original)).toBe(true);
  await f.write("latest work");
  await writeFile(join(f.input.runtimeDir, "project-checkpoints"), "store unavailable");
  await expect(f.save("latest work")).rejects.toThrow();
  expect(await readFile(join(f.directory, f.input.path), "utf8")).toBe("latest work");
});
