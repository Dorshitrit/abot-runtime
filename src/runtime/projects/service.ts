import { randomUUID } from "node:crypto";
import type { RuntimeConfig, SessionStore, ToolPermissionMode } from "../ports.js";
import { copySessionProject } from "../../sessions/project-binding.js";
import { runtimeProjectRepository } from "./repository.js";
import {
  browseProjectFolders,
  projectDisplayName,
  resolveProjectDirectory,
} from "./folders.js";
import {
  ProjectOperationError,
  type RuntimeProjectService,
} from "./contracts.js";

function hasProjectDeleteTarget(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return value.trim().length > 0;
}

export function createRuntimeProjectService(
  config: RuntimeConfig,
  sessions: Pick<SessionStore, "getOrCreateSession">,
): RuntimeProjectService {
  const repository = runtimeProjectRepository(config.paths.runtimeDir);
  const get = async (id: string) =>
    (await repository.list()).find((project) => project.id === id) ?? null;
  return Object.freeze({
    list: () => repository.list(),
    catalog: () => repository.catalog(),
    async delete(projectId: string) {
      if (!hasProjectDeleteTarget(projectId))
        throw new ProjectOperationError("project_id_required", "Select a project to delete.");
      await repository.delete(projectId);
    },
    get,
    async create(input: { name?: string; directory: string }) {
      const directory = await resolveProjectDirectory(input.directory);
      return repository.create({
        id: randomUUID(),
        name: projectDisplayName(input.name, directory),
        directory,
        createdAt: new Date().toISOString(),
      });
    },
    browseFolders: (input?: { path?: string; cursor?: string }) =>
      browseProjectFolders(config.paths.agentWorkDir, input),
    async createSession(projectId: string, toolPermissionMode: ToolPermissionMode = "ask") {
      const record = await get(projectId);
      if (!record)
        throw new ProjectOperationError(
          "project_not_found",
          "This project no longer exists.",
          404,
        );
      await resolveProjectDirectory(record.directory);
      const project = copySessionProject(record);
      const sessionId = randomUUID();
      await sessions.getOrCreateSession(sessionId, { project, toolPermissionMode });
      return { sessionId, project };
    },
  });
}
