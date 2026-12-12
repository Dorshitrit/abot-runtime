import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { SessionRecord } from "../../sessions/types.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { loadConfiguredRuntimePlugins, runtimePluginsToToolModules } from "../plugins/loader.js";
import { bindProjectFileMutationBackup } from "../project-checkpoints/request-mutation-backup.js";
import { listProjectCheckpoints, readProjectCheckpoint } from "../project-checkpoints/store.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { loadPublicRuntimeConfig } from "./public-runtime-config-fixture.js";

async function projectWrites(resuming: boolean) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-project-writes-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const base = loadPublicRuntimeConfig(["filesystem"]);
  const config = { ...base, paths: { ...base.paths, runtimeDir: join(root, "runtime"), workspaceDir: join(root, "workspace") } };
  const project = { id: "selected-project", name: "Selected project", directory: join(root, "project") };
  await mkdir(project.directory);
  const createdAt = new Date().toISOString();
  await runtimeProjectRepository(config.paths.runtimeDir).create({ ...project, createdAt });
  const session: SessionRecord = { id: "chat", project, title: "", createdAt, updatedAt: createdAt,
    lastAgentMode: "reasoning", messageCount: 0, messages: [] };
  const registry = createConfiguredToolRegistry(config, runtimePluginsToToolModules(loadConfiguredRuntimePlugins(config)));
  const backupBeforeFileMutation = bindProjectFileMutationBackup({
    project: resuming ? undefined : project, resuming, workingDirectory: project.directory, config,
    sessionId: session.id, requestId: "turn", store: { getSessionById: async () => session }, signal: new AbortController().signal,
  });
  const prepared = await registry.prepareRequest!({ backupBeforeFileMutation });
  const filename = join(project.directory, "notes.txt");
  const write = (content: string) => prepared.execute({ tool: "write_file", params: { path: "notes.txt", content } },
    { requestWorkingDirectory: project.directory });
  const edit = (content: string) => prepared.execute({ tool: "edit_file", params: { path: "notes.txt", content,
    instruction: "Replace the first line.", selection: JSON.stringify({ placement: "replace", start_line: 1, end_line: 1 }) } },
    { requestWorkingDirectory: project.directory });
  const points = () => listProjectCheckpoints(config.paths.runtimeDir, project, session.id);
  const read = (id: string) => readProjectCheckpoint(config.paths.runtimeDir, project, session.id, id);
  return { filename, write, edit, points, read, config, backupBeforeFileMutation };
}

test.each([false, true])("direct edits preserve each exact before-image; resumed=%s", async resuming => {
  const f = await projectWrites(resuming);
  expect(await f.write("created")).toMatchObject({ ok: true });
  const externalBytes = Buffer.from("\uFEFFexternal edit\r\n");
  await writeFile(f.filename, externalBytes);
  expect(await f.write("version two")).toMatchObject({ ok: true });
  expect(await f.edit("version three")).toMatchObject({ ok: true });
  expect(await f.write("version three")).toMatchObject({ ok: true, data: { mutationEvidence: false } });
  const points = await f.points();
  expect(points).toHaveLength(2);
  const saved = await Promise.all(points.map(point => f.read(point.id)));
  expect(saved.map(point => point.files[0])).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "notes.txt", bytes: externalBytes.toString("base64") }),
    expect.objectContaining({ path: "notes.txt", bytes: Buffer.from("version two").toString("base64") }),
  ]));
  expect(await readFile(f.filename, "utf8")).toBe("version three");
});

test("a real backup rejection leaves the original untouched for both direct operations", async () => {
  const f = await projectWrites(false);
  const original = "CLIENT_PASSWORD=synthetic-fixture-value";
  await writeFile(f.filename, original);
  for (const mutate of [f.write, f.edit]) {
    expect(await mutate("new")).toMatchObject({ ok: false, errorCode: "project_backup_failed" });
    expect(await readFile(f.filename, "utf8")).toBe(original);
  }
  expect(await f.points()).toEqual([]);
});

test("a project target that now resolves outside the project is refused; a separate workspace is out of scope", async () => {
  const f = await projectWrites(false);
  const resolver = createRuntimeToolPathResolver(f.config.paths);
  const otherFile = resolver.resolve("workspace/notes.txt");
  await expect(f.backupBeforeFileMutation!(otherFile, "unused")).resolves.toBeUndefined();
  await expect(f.backupBeforeFileMutation!({ ...otherFile, location: "agent_work" }, "unused"))
    .rejects.toThrow("project_backup_project_changed");
});
