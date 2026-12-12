import type { SessionProject } from "../../sessions/project-binding.js";
import type { EventSink, RuntimeConfig } from "../ports.js";
import type { RequestSessionStore } from "../request/session-store.js";
import { SessionDeletedError } from "../session/session-lifecycle-store.js";
import { projectProtectedRuntimePaths } from "../projects/protected-paths.js";
import { captureProjectCheckpoint } from "./capture.js";

/** The request owner passes a project only for an admitted, newly opened turn. */
export async function captureTurnStartCheckpoint(input: {
  project?: SessionProject;
  config?: RuntimeConfig;
  sessionId: string;
  requestId: string;
  sessionStore: RequestSessionStore;
  signal: AbortSignal;
  events: Pick<EventSink, "event">;
}): Promise<void> {
  const { project, config, sessionId, requestId, signal } = input;
  if (!project || !config) return;
  signal.throwIfAborted();
  try {
    await captureProjectCheckpoint({
      project, sessionId, requestId, signal,
      runtimeDir: config.paths.runtimeDir,
      protectedPaths: projectProtectedRuntimePaths(config),
      assertSessionLive: async () => {
        if (!input.sessionStore.getSessionById) throw new Error("project_checkpoint_session_unavailable");
        const current = await input.sessionStore.getSessionById(sessionId);
        if (current?.project?.id !== project.id || current.project.directory !== project.directory)
          throw new SessionDeletedError(sessionId);
      },
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SessionDeletedError) throw error;
    input.events.event("project.checkpoint.unavailable", {
      sessionId, message: "ABot could not save a restore point at the start of this turn.",
    });
  }
}
