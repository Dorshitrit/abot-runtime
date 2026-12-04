import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolRequestDisposer } from "../../capabilities/tool-media.js";
import type { RuntimeToolPathResolver } from "../../capabilities/tool-types.js";
import type { SessionRecord } from "../../sessions/types.js";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { runtimeProjectRepository } from "../projects/repository.js";

/** Captured by the request owner and serialized only in its trusted approval continuation. */
export type SandboxProjectIdentity = Readonly<{
  id: string; directory: string; device: string; inode: string; birthtimeNs: string;
}>;
type RequestGrant = Readonly<{stateDir: string; sessionId: string; requestId?: string; signal: AbortSignal;
  assertSessionLive?: () => Promise<void>;
  scope: {kind: "private"} | {kind: "project"; project: SandboxProjectIdentity}}>;
const grants = new WeakMap<RuntimeToolPathResolver, RequestGrant>();

async function projectIdentity(id: string, directory: string): Promise<SandboxProjectIdentity | undefined> {
  const actual = await realpath(directory);
  if (actual !== directory) return;
  const info = await lstat(directory, {bigint: true});
  if (!info.isDirectory() || info.ino <= 0n) return;
  return {id, directory, device: String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs)};
}

function sameProject(left: SandboxProjectIdentity, right: SandboxProjectIdentity): boolean {
  return left.id === right.id && left.directory === right.directory && left.device === right.device &&
    left.inode === right.inode && left.birthtimeNs === right.birthtimeNs;
}

/** Only live host session state and the environment's project catalog can mint a command resolver. */
export async function bindSandboxRequestPaths(input: {
  runtimeDirectory: string; sessionId: string; requestId?: string; session: Pick<SessionRecord, "id" | "project"> | null;
  requestWorkingDirectory: string; onDispose: ToolRequestDisposer;
  resume?: {project?: SandboxProjectIdentity}; assertSessionLive?: () => Promise<void>;
}): Promise<{resolver: RuntimeToolPathResolver; project?: SandboxProjectIdentity}> {
  const stateDir = resolve(input.runtimeDirectory, "command-sandbox");
  // This address lets plugins describe a cwd without ever examining the configured host project.
  // Execution translates it back to a relative path and the host opens its private session work area.
  const address = join(stateDir, "addresses", createHash("sha256").update(input.sessionId).digest("hex"));
  const unavailable = () => ({resolver: createRuntimeToolPathResolver({agentWorkDir: address, workspaceDir: address})});
  const session = input.session;
  if (!session || !session.id || session.id !== input.sessionId) return unavailable();
  let grant: RequestGrant["scope"] = {kind: "private"};
  if (session.project) {
    const {id, directory} = session.project;
    if (input.requestWorkingDirectory !== directory || (input.resume && !input.resume.project)) return unavailable();
    const catalog = await runtimeProjectRepository(input.runtimeDirectory).list().catch(() => undefined);
    if (!catalog?.some(project => project.id === id && project.directory === directory)) return unavailable();
    const current = await projectIdentity(id, directory).catch(() => undefined);
    if (!current || (input.resume?.project && !sameProject(input.resume.project, current))) return unavailable();
    grant = {kind: "project", project: Object.freeze(current)};
  } else if (input.resume?.project) return unavailable();
  const root = grant.kind === "project" ? grant.project.directory : address;
  const resolver = createRuntimeToolPathResolver({agentWorkDir: root, workspaceDir: root});
  const lifetime = new AbortController();
  grants.set(resolver, {stateDir, sessionId: session.id, requestId: input.requestId, scope: grant, signal: lifetime.signal,
    ...(grant.kind === "private" && input.assertSessionLive ? {assertSessionLive: input.assertSessionLive} : {})});
  input.onDispose(() => {grants.delete(resolver); lifetime.abort();});
  return {resolver, ...(grant.kind === "project" ? {project: grant.project} : {})};
}

export async function resolveSandboxRequest(paths: RuntimeToolPathResolver, stateDir: string, cwd: string) {
  const grant = grants.get(paths);
  if (!grant || grant.stateDir !== resolve(stateDir)) throw new Error("sandbox_request_authority_unavailable");
  const target = paths.resolve(cwd, {requirePath: true, allowedLocations: ["agent_work", "workspace"]});
  if (grant.scope.kind === "private") return {kind: "private" as const, sessionId: grant.sessionId, requestId: grant.requestId,
    cwd: target.relativePath || ".", signal: grant.signal, assertSessionLive: grant.assertSessionLive};
  const {project} = grant.scope;
  if (target.rootPath !== project.directory) throw new Error("sandbox_project_source_changed");
  const current = await projectIdentity(project.id, project.directory).catch(() => undefined);
  if (!current || !sameProject(project, current) || !grants.has(paths)) throw new Error("sandbox_project_source_changed");
  return {kind: "project" as const, sessionId: grant.sessionId, requestId: grant.requestId,
    target: {...target, projectIdentity: project}, signal: grant.signal, writeback: "automatic" as const};
}
