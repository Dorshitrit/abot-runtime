import { copySessionProject, type SessionProject } from "../../sessions/project-binding.js";
import { resolveProjectDirectory } from "../projects/folders.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { AgentStateError } from "./state-error.js";

/** A project selection identifies an existing registration. Never fall back to a different folder. */
export async function resolveAgentProject(runtimeDir: string, projectId: string): Promise<SessionProject> {
  try {
    const projects = await runtimeProjectRepository(runtimeDir).list();
    const project = projects.find(record => record.id === projectId);
    // Project creation stores the canonical path. A new symlink must not redirect later work.
    if (project && await resolveProjectDirectory(project.directory) === project.directory)
      return copySessionProject(project);
  } catch {
    // Keep filesystem paths, registry content and host errors out of Agent messages.
  }
  throw new AgentStateError("agents_project_unavailable");
}
