import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import { FileAgentStateStore } from "../../../runtime/agents/file-store.js";
import { agentDefinition, commitAgentCommand } from "../../../runtime/__tests__/support/agents-foundation-fixture.js";
import { bindSandboxRequestPaths, resolveSandboxRequest } from "../../../runtime/command-sandbox/request-authority.js";
import { prepareCommandProject } from "../../../runtime/command-sandbox/project-command.js";
import { tryClaimRestoreFolder } from "../../../runtime/command-sandbox/source-queue.js";
import type { ProjectChangesEnvironments } from "../access.js";
import { ProjectRestoreService } from "../restore-service.js";

let privateHome: string;
vi.mock("../../../runtime/command-sandbox/host/process.js", async original => ({
  ...await original<typeof import("../../../runtime/command-sandbox/host/process.js")>(),
  hostHome: () => privateHome,
}));

const execute = promisify(execFile);

async function setup(agentId?: string, encoding?: string) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "work-restore-")));
  onTestFinished(() => rm(base, {recursive: true, force: true}));
  privateHome = join(base, "host");
  const work = join(base, "work"), runtimeDir = join(base, "runtime"), scratch = join(base, "scratch");
  await Promise.all([work, runtimeDir, scratch].map(path => mkdir(path)));
  const sessionId = "session-a", requestId = "change-1";
  if (agentId) {
    const store = new FileAgentStateStore(join(runtimeDir, "agents", "state.json"));
    await commitAgentCommand(store, {kind: "register_agent", agentId, definition: agentDefinition()});
    await commitAgentCommand(store, {kind: "bind_session", sessionId, agentId, purpose: "Editing"});
  }
  const paths = {runtimeDir, agentWorkDir: work, sessionsDir: join(runtimeDir, "sessions"),
    attachmentsDir: join(runtimeDir, "attachments"), compiledDir: join(base, "compiled"),
    sharedDir: join(base, "shared"), traceFile: join(base, "trace")};
  const config = {paths, requestRunner: {configPath: join(base, "settings")}};
  const session = {id: sessionId};
  const host = {services: {config, sessions: {getSessionById: async (id: string) => ({id})}}};
  const environments = {environmentConfig: () => undefined, setupRequirement: () => null, get: () => host} as unknown as ProjectChangesEnvironments;
  const stateDir = join(runtimeDir, "command-sandbox");
  const {resolver} = await bindSandboxRequestPaths({runtimeDirectory: runtimeDir, sessionId, session, requestId,
    agentWorkDirectory: work, requestWorkingDirectory: work, onDispose: () => {}});
  const grant = await resolveSandboxRequest(resolver, stateDir, ".");
  if (grant.kind !== "project" || !grant.target.projectIdentity) throw new Error("work folder not bound");
  const source = grant.target.projectIdentity;
  const contents = {source: "Original\r\n", destination: "Older destination", edit: "\uFEFFbefore\r\n", removed: "שלום"};
  await Promise.all(Object.entries(contents).map(([name, value]) => writeFile(join(work, name), value)));
  if (encoding) {
    await chmod(join(work, "edit"), 0o640);
    await execute("/usr/bin/xattr", ["-w", "com.apple.TextEncoding", encoding, join(work, "edit")]);
  }
  const command = await prepareCommandProject(grant.target,
    {agentWorkDir: work, workspaceDir: work, stateDir, runtimeStateRoot: runtimeDir}, scratch, true, grant.signal, grant);
  await command.save([
    {path: "source", after: null, executable: false},
    {path: "destination", after: contents.source, executable: false, renamedFrom: "source"},
    {path: "edit", after: "after", executable: false}, {path: "removed", after: null, executable: false, removed: true},
    {path: "created", after: "output", executable: false},
  ], grant.signal);
  await command.workspace.dispose();
  const service = () => new ProjectRestoreService(environments, () => "dev");
  const points = await service().list("dev", sessionId, agentId);
  expect(points).toHaveLength(1);
  const args = ["dev", sessionId, points[0].id] as const;
  const files = await service().files(...args, agentId);
  expect(files.map(file => file.path).sort()).toEqual(Object.keys(contents).sort());
  return {args, work, service: service(), ids: files.map(file => file.id), source, contents};
}

it.each([undefined, "agent-a"])("restores a single command after staging cleanup and service restart (owner %s)", async owner => {
  const {service, args, ids, work, contents} = await setup(owner);
  const before = await service.preview(...args, ids, owner);
  expect(before.files.map(file => file.action).sort()).toEqual(["create", "create", "replace", "replace"]);
  const result = await service.apply(...args, ids, before.revision, owner);
  expect(result.applied.sort()).toEqual(ids.sort());
  for (const [name, value] of Object.entries(contents)) expect(await readFile(join(work, name), "utf8")).toBe(value);
  expect(await readFile(join(work, "created"), "utf8")).toBe("output");
  await expect(service.files("dev", "another", args[2])).rejects.toMatchObject({statusCode: 404});
  await expect(service.files(...args, "wrong-agent")).rejects.toMatchObject({statusCode: 404});
  if (owner) await expect(service.list("dev", args[1])).rejects.toThrow("agent_session_requires_agents_workspace");
});

it.runIf(process.platform === "darwin").each(["utf-8;134217984", "utf-16"])(
  "restores only compatible TextEdit documents without losing metadata (%s)", async encoding => {
    const {service, args, work, contents} = await setup(undefined, encoding);
    const file = join(work, "edit");
    const id = (await service.files(...args)).find(item => item.path === "edit")!.id;
    const {revision} = await service.preview(...args, [id]);
    const result = await service.apply(...args, [id], revision);
    const supported = encoding === "utf-8;134217984";
    expect(result).toEqual({applied: supported ? [id] : [], failed: supported ? [] : [id], unchanged: []});
    expect(await readFile(file, "utf8")).toBe(supported ? contents.edit : "after");
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect((await execute("/usr/bin/xattr", ["-p", "com.apple.TextEncoding", file])).stdout.trim()).toBe(encoding);
  });

it("rejects a busy folder, stale preview and replacement root without applying part of a selection", async () => {
  const {service, args, ids, work, source} = await setup();
  const {revision} = await service.preview(...args, ids);
  const release = await tryClaimRestoreFolder(source);
  if (!release) throw new Error("fixture lock unavailable");
  try {
    await expect(service.apply(...args, ids, revision)).rejects.toMatchObject({code: "restore_folder_busy"});
  } finally { await release(); }
  await writeFile(join(work, "edit"), "user edit");
  await expect(service.apply(...args, ids, revision)).rejects.toMatchObject({statusCode: 409});
  expect(await readFile(join(work, "edit"), "utf8")).toBe("user edit");
  await expect(readFile(join(work, "removed"))).rejects.toMatchObject({code: "ENOENT"});
  await rename(work, work + "-old");
  await mkdir(work);
  expect(await service.list("dev", args[1])).toEqual([]);
  await expect(service.apply(...args, ids, revision)).rejects.toMatchObject({statusCode: 404});
});
