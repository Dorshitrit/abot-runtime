import { mkdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createInMemorySessionStore } from "../adapters/in-memory-session-store.js";
import { prepareSandboxCommandPaths } from "../request/sandbox-command-paths.js";
import { createRuntimeProjectService } from "../projects/service.js";
import { createCommandSandbox } from "../command-sandbox/service.js";
import { bindSandboxRequestPaths, type SandboxProjectIdentity } from "../command-sandbox/request-authority.js";
import { startIsolatedCommand } from "../command-sandbox/start.js";
import { createProjectFixture } from "./support/project-fixture.js";

vi.mock("../command-sandbox/start.js", () => ({startIsolatedCommand: vi.fn()}));
let f: Awaited<ReturnType<typeof createProjectFixture>>;
beforeEach(async () => { f = await createProjectFixture(); });
afterEach(async () => { vi.clearAllMocks(); await f.close(); });
async function record() {
  const sessions = createInMemorySessionStore();
  const projects = createRuntimeProjectService(f.config, sessions);
  const project = await projects.create({directory: f.directories[2]!});
  const {sessionId} = await projects.createSession(project.id);
  const session = (await sessions.getSessionById(sessionId))!;
  return {project, projects, sessions, session};
}
const request = (cwd: string) => ({command: "example", cwd, timeoutMs: 500});
function host(stateDir = join(f.config.paths.runtimeDir, "command-sandbox")) {
  return createCommandSandbox({agentWorkDir: f.config.paths.agentWorkDir, workspaceDir: f.config.paths.workspaceDir, stateDir});
}
function bind(session: Parameters<typeof bindSandboxRequestPaths>[0]["session"], resume?: {project?: SandboxProjectIdentity}) {
  const callbacks: (() => void | Promise<void>)[] = [];
  const sessionId = session?.id ?? "missing";
  return bindSandboxRequestPaths({runtimeDirectory: f.config.paths.runtimeDir, sessionId, session, requestId: "bound-request",
    requestWorkingDirectory: session?.project?.directory ?? f.config.paths.agentWorkDir, resume,
    onDispose: callback => {callbacks.push(callback);}}).then(paths => ({...paths, dispose: () => Promise.all(callbacks.map(callback => callback()))}));
}

test("the selected project binds both logical namespaces to the same directory", async () => {
  const {session, project} = await record();
  await mkdir(join(project.directory, "src"));
  const paths = await bind(session);
  for (const cwd of [".", "src", "workspace/src", join(project.directory, "src")]) {
    await host().start(request(cwd), paths.resolver);
    expect(vi.mocked(startIsolatedCommand).mock.lastCall).toEqual([expect.objectContaining(request(cwd)),
      expect.objectContaining({rootPath: project.directory, relativePath: cwd === "." ? "" : "src",
        projectIdentity: expect.objectContaining({id: project.id, directory: project.directory})}), expect.any(Object), "automatic",
      session.id, undefined, "bound-request"]);
  }
  await expect(host().start(request(f.config.paths.workspaceDir), paths.resolver)).rejects.toThrow();
  const signal = vi.mocked(startIsolatedCommand).mock.lastCall![0].signal!;
  expect(signal.aborted).toBe(false);
  await paths.dispose();
  expect(signal.aborted).toBe(true);
  await expect(host().start(request("."), paths.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
});

test("private sessions, unbound execution, other environments and forged handles never select a host project", async () => {
  const paths = await bind({id: "ordinary"});
  const cwd = paths.resolver.resolve("workspace/build").absolutePath;
  const extraArgs = {...request(cwd), projectRoot: f.directories[2], toolPermissionMode: "full_plus", sessionId: "different", requestId: "different"};
  await host().start(extraArgs, paths.resolver);
  expect(vi.mocked(startIsolatedCommand).mock.lastCall).toEqual([expect.objectContaining(request("build")), undefined,
    expect.any(Object), undefined, "ordinary", undefined, "bound-request"]);
  await expect(host().start(request(f.config.paths.agentWorkDir), paths.resolver)).rejects.toThrow();
  await expect(host(join(f.root, "other")).start(request("."), paths.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
  const forged = {resolve: vi.fn(paths.resolver.resolve)};
  await expect(host().start(request("."), forged)).rejects.toThrow("sandbox_request_authority_unavailable");
  expect(forged.resolve).not.toHaveBeenCalled();
  await host().start(request("."));
  expect(vi.mocked(startIsolatedCommand).mock.lastCall).toEqual([request("."), undefined, expect.any(Object)]);
  const missing = await bind(null);
  await expect(host().start(request("."), missing.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
});

test("resumes only the saved project identity and refuses an unregistered project or changed directory", async () => {
  const {projects, project, session} = await record();
  const original = await bind(session);
  const resumed = await bind(session, {project: original.project});
  await host().start(request("."), resumed.resolver);
  expect(vi.mocked(startIsolatedCommand).mock.lastCall?.[3]).toBe("automatic");
  for (const snapshot of [{}, {project: {...original.project!, inode: "0"}}]) {
    const changed = await bind(session, snapshot);
    await expect(host().start(request("."), changed.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
  }
  const forgery = await bind({...session, project: {...project, directory: f.directories[3]!}});
  await expect(host().start(request("."), forgery.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
  await rename(project.directory, join(f.root, "former-project"));
  await mkdir(project.directory);
  await expect(host().start(request("."), original.resolver)).rejects.toThrow("sandbox_project_source_changed");
  const exchanged = await bind(session, {project: original.project});
  await expect(host().start(request("."), exchanged.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
  await projects.delete(project.id);
  const removed = await bind(session);
  await expect(host().start(request("."), removed.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
});

test.skipIf(process.platform === "win32")("a selected path retargeted to another directory is never granted", async () => {
  const {project, session} = await record();
  const paths = await bind(session);
  await rename(project.directory, join(f.root, "original"));
  await symlink(f.directories[3]!, project.directory);
  await expect(host().start(request("."), paths.resolver)).rejects.toThrow("sandbox_project_source_changed");
  const rebound = await bind(session);
  await expect(host().start(request("."), rebound.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
});

test("request preparation rebuilds a parked resolver from the stored session and captured project", async () => {
  const {session, project, sessions} = await record();
  const config = {...f.config, toolSandboxEnabled: true};
  const input = {config, sessionId: session.id, store: sessions, opened: session, workingDirectory: project.directory,
    onDispose: () => {}};
  const opened = await prepareSandboxCommandPaths(input);
  const resume = JSON.parse(JSON.stringify({sandboxProject: opened!.project, requestWorkingDirectory: project.directory,
    seed: {toolPermissionMode: "ask"}}));
  const awaiting = vi.spyOn(sessions, "getSessionById");
  const restored = await prepareSandboxCommandPaths({...input, opened: undefined, resume});
  expect(awaiting).toHaveBeenCalledWith(session.id);
  await host().start(request("."), restored!.resolver);
  expect(vi.mocked(startIsolatedCommand).mock.lastCall?.[3]).toBe("automatic");
  awaiting.mockResolvedValueOnce(null);
  const unavailable = await prepareSandboxCommandPaths({...input, resume});
  await expect(host().start(request("."), unavailable!.resolver)).rejects.toThrow("sandbox_request_authority_unavailable");
  expect(await prepareSandboxCommandPaths({...input, config: f.config})).toBeUndefined();
});

test("a private command retains only its live session and stops on request disposal or cancellation", async () => {
  const sessions = createInMemorySessionStore();
  const session = await sessions.getOrCreateSession("private-session");
  let dispose!: () => void | Promise<void>;
  const paths = (await prepareSandboxCommandPaths({config: {...f.config, toolSandboxEnabled: true}, sessionId: session.id,
    store: sessions, opened: session, workingDirectory: f.config.paths.agentWorkDir,
    onDispose: callback => {dispose = callback;}}))!;
  const cancelled = new AbortController();
  await host().start({...request("."), signal: cancelled.signal}, paths.resolver);
  const first = vi.mocked(startIsolatedCommand).mock.lastCall!;
  expect(first[0].signal!.aborted).toBe(false);
  cancelled.abort();
  expect(first[0].signal!.aborted).toBe(true);
  await host().start(request("."), paths.resolver);
  const active = vi.mocked(startIsolatedCommand).mock.lastCall!;
  await expect(active[5]!()).resolves.toBeUndefined();
  vi.spyOn(sessions, "getSessionById").mockResolvedValueOnce(null);
  await expect(active[5]!()).rejects.toThrow("sandbox_session_unavailable");
  await dispose();
  expect(active[0].signal!.aborted).toBe(true);
});
