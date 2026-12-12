import type { ReviewBackupAccess } from "../../runtime/command-sandbox/review/project-backup.js";
import { projectProtectedRuntimePaths } from "../../runtime/projects/protected-paths.js";
import type { RuntimeEnvironment } from "./contracts.js";

export function sandboxReviewBackupAccess(services: Pick<RuntimeEnvironment["services"], "config" | "sessions">,
  boundSessionId?: string): ReviewBackupAccess {
  return {
    get protectedPaths() { return projectProtectedRuntimePaths(services.config); },
    async assertSessionLive(sessionId, project) {
      if (boundSessionId && sessionId !== boundSessionId) throw new Error("sandbox_session_unavailable");
      const session = await services.sessions.getSessionById(sessionId);
      if (session?.id !== sessionId || session.project?.id !== project.id || session.project.directory !== project.directory)
        throw new Error("sandbox_session_unavailable");
    },
  };
}
