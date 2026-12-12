import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";
import { runtimeProjectRepository } from "../../../runtime/projects/repository.js";
import { captureProjectCheckpoint } from "../../../runtime/project-checkpoints/capture.js";
import type { ProjectChangesEnvironments } from "../access.js";
import { ProjectRestoreService } from "../restore-service.js";

async function setup() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "abot-restore-")));
  onTestFinished(() => rm(base, {recursive: true, force: true}));
  const root = join(base, "repo"), runtimeDir = join(base, "runtime");
  await Promise.all([mkdir(root), mkdir(runtimeDir)]);
  const project = {id: "test-project", name: "Project", directory: root};
  await runtimeProjectRepository(runtimeDir).create({...project, createdAt: new Date().toISOString()});
  const session = "test-session", environment = "dev";
  const config = {
    paths: {runtimeDir, sessionsDir: join(base, "sessions"), attachmentsDir: join(base, "attachments"),
      compiledDir: join(base, "compiled"), sharedDir: join(base, "shared"), traceFile: join(base, "trace")},
    requestRunner: {configPath: join(base, "settings")},
  };
  const host = {services: {config, sessions: {getSessionById: async (id: string) => ({id, project})}}};
  const environments = {environmentConfig: () => undefined, setupRequirement: () => null, get: () => host} as unknown as ProjectChangesEnvironments;
  const service = new ProjectRestoreService(environments, () => environment);
  const write = (path: string, data: string | Buffer) => writeFile(join(root, path), data);
  const git = (...args: string[]) => promisify(execFile)("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], {cwd: root});
  await git("init", "-q");
  await write("calibration.bin", "baseline");
  await write("target", "baseline");
  await write("removed", "baseline");
  await git("add", ".");
  await git("commit", "-qm", "baseline");
  const capture = async () => {
    const point = await captureProjectCheckpoint({project, runtimeDir, sessionId: session, requestId: "request"});
    expect(point).not.toBeNull();
    const args = [environment, session, point!.id] as const;
    const files = await service.files(...args);
    const select = (...paths: string[]) => paths.map(path => files.find(file => file.path === path)!.id);
    return {args, select};
  };
  return { root, project, runtimeDir, base, write, git, capture, service };
}

describe("project restore points", () => {
  it.each(["overwrite", "delete"])("restores the unstaged raw bytes after %s, preserving the other edit and exact index", async damage => {
    const f = await setup();
    const original = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 13, 10, 0, 3]);
    await f.write("calibration.bin", "staged independently");
    await f.git("add", "calibration.bin");
    await f.write("calibration.bin", original);
    const index = await readFile(join(f.root, ".git/index"));
    const {args, select} = await f.capture();
    const ids = select("calibration.bin");
    await f.write("target", "successful fix");
    if (damage === "overwrite") await f.write("calibration.bin", "damaged");
    else await unlink(join(f.root, "calibration.bin"));
    const preview = await f.service.preview(...args, ids);
    expect(preview.files[0]).toMatchObject({ action: damage === "overwrite" ? "replace" : "create", savedBytes: original.length });
    expect(await f.service.apply(...args, ids, preview.revision)).toEqual({applied: ids, unchanged: [], failed: []});
    expect(await readFile(join(f.root, "calibration.bin"))).toEqual(original);
    expect(await readFile(join(f.root, "target"), "utf8")).toBe("successful fix");
    expect(await readFile(join(f.root, ".git/index"))).toEqual(index);
  });

  it("rejects the entire stale selection and requires a new preview after an external edit", async () => {
    const f = await setup();
    const {args, select} = await f.capture();
    const ids = select("target", "calibration.bin");
    await f.write("target", "first");
    await f.write("calibration.bin", "second");
    const preview = await f.service.preview(...args, ids);
    expect(preview.files.map(file => file.patch)).toEqual(expect.arrayContaining([expect.stringContaining("+baseline")]));
    await f.write("calibration.bin", "new external edit");
    await expect(f.service.apply(...args, ids, preview.revision)).rejects.toMatchObject({statusCode: 409});
    expect(await readFile(join(f.root, "target"), "utf8")).toBe("first");
    expect(await readFile(join(f.root, "calibration.bin"), "utf8")).toBe("new external edit");
    const renewed = await f.service.preview(...args, ids);
    expect(renewed.revision).not.toBe(preview.revision);
    expect((await f.service.apply(...args, ids, renewed.revision)).applied.sort()).toEqual(ids.sort());
  });

  it("reapplies only a recorded absence and restores an untracked file", async () => {
    const f = await setup();
    await unlink(join(f.root, "removed"));
    await f.write("new", "untracked before turn");
    const {args, select} = await f.capture();
    const ids = select("removed", "new");
    await f.write("removed", "recreated after capture");
    await unlink(join(f.root, "new"));
    const preview = await f.service.preview(...args, ids);
    expect(preview.files.map(file => file.action).sort()).toEqual(["create", "delete"]);
    expect((await f.service.apply(...args, ids, preview.revision)).applied.sort()).toEqual(ids.sort());
    await expect(readFile(join(f.root, "removed"))).rejects.toMatchObject({code:"ENOENT"});
    expect(await readFile(join(f.root, "new"), "utf8")).toBe("untracked before turn");
  });

  it("recreates missing parent directories for two selected files without restoring their sibling", async () => {
    const f = await setup();
    await mkdir(join(f.root, "sub/deep"), {recursive:true});
    for (const name of ["one", "two", "three"]) await f.write("sub/deep/" + name, name);
    const {args, select} = await f.capture();
    await rm(join(f.root, "sub"), {recursive:true});
    const ids = select("sub/deep/one", "sub/deep/two");
    const preview = await f.service.preview(...args, ids);
    expect(preview.files.map(file => file.action)).toEqual(["create", "create"]);
    expect((await f.service.apply(...args, ids, preview.revision)).applied.sort()).toEqual(ids.sort());
    expect(await readFile(join(f.root, "sub/deep/one"), "utf8")).toBe("one");
    await expect(readFile(join(f.root, "sub/deep/three"))).rejects.toMatchObject({code:"ENOENT"});
  });

  it("binds confirmation to the point, file selection and current policy", async () => {
    const f = await setup();
    const {args, select} = await f.capture();
    const ids = select("target");
    await f.write("target", "changed");
    const preview = await f.service.preview(...args, ids);
    await expect(f.service.apply(...args, select("removed"), preview.revision)).rejects.toMatchObject({statusCode: 409});
    await f.write(".gitignore", "target\n");
    await expect(f.service.apply(...args, ids, preview.revision)).rejects.toMatchObject({statusCode: 409});
    expect((await f.service.preview(...args, ids)).files[0]?.action).toBe("unavailable");
    expect(await f.service.list(args[0], "another-session")).toEqual([]);
    expect(await readFile(join(f.root, "target"), "utf8")).toBe("changed");
  });

  it.skipIf(process.platform === "win32")("invalidates a missing target preview when its parent becomes a symlink", async () => {
    const f = await setup();
    await mkdir(join(f.root, "sub"));
    await f.write("sub/file", "original");
    const {args, select} = await f.capture();
    const ids = select("sub/file");
    await unlink(join(f.root, "sub/file"));
    const preview = await f.service.preview(...args, ids);
    await rm(join(f.root, "sub"), {recursive: true});
    await symlink(f.base, join(f.root, "sub"));
    await expect(f.service.apply(...args, ids, preview.revision)).rejects.toMatchObject({statusCode: 409});
    await expect(readFile(join(f.base, "file"))).rejects.toMatchObject({code:"ENOENT"});
  });
});
