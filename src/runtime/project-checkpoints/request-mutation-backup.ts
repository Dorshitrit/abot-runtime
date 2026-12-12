import { isAbsolute, relative, sep } from "node:path";
import type { ToolRequestPreparationContext } from "../../capabilities/tool-request-resources.js";
import type { SessionProject } from "../../sessions/project-binding.js";
import { isWithin } from "../command-sandbox/workspace/policy.js";
import type { RuntimeConfig } from "../ports.js";
import { projectProtectedRuntimePaths } from "../projects/protected-paths.js";
import type { RequestSessionStore } from "../request/session-store.js";
import { saveProjectMutationBackup } from "./mutation-backup.js";

/** Only the admitted request can select the project and its private backup destination. */
export function bindProjectFileMutationBackup(input: {
  project?: SessionProject; resuming: boolean; workingDirectory: string;
  config?: RuntimeConfig; sessionId: string; requestId: string; store: Pick<RequestSessionStore, "getSessionById">; signal: AbortSignal;
}): ToolRequestPreparationContext["backupBeforeFileMutation"] {
  if (!input.project && !input.resuming) return;
  const activeSession = () => input.store.getSessionById?.(input.sessionId);
  return async ({ absolutePath, location }, expectedSha256) => {
    if (!isAbsolute(absolutePath)) throw new Error("project_backup_target_invalid");
    const inProject = isWithin(input.workingDirectory, absolutePath);
    if (!inProject && location !== "agent_work") return;
    input.signal.throwIfAborted();
    const current = await activeSession();
    if (current?.id !== input.sessionId) throw new Error("project_backup_session_unavailable");
    const project = input.project ?? current.project;
    if (!project && input.workingDirectory === input.config?.paths.agentWorkDir) return;
    if (!input.config || !project || project.directory !== input.workingDirectory || !inProject)
      throw new Error("project_backup_project_changed");
    const assertSessionLive = async () => {
      input.signal.throwIfAborted();
      const live = await activeSession();
      if (live?.id !== input.sessionId || live.project?.id !== project.id || live.project.directory !== project.directory)
        throw new Error("project_backup_project_changed");
    };
    await saveProjectMutationBackup({
      project, runtimeDir: input.config.paths.runtimeDir, protectedPaths: projectProtectedRuntimePaths(input.config),
      sessionId: input.sessionId, requestId: input.requestId, signal: input.signal, assertSessionLive,
      path: relative(project.directory, absolutePath).split(sep).join("/"), expectedSha256,
    });
    input.signal.throwIfAborted();
  };
}
