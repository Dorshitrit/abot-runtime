import type { ToolRequestDisposer } from "../../capabilities/tool-media.js";
import type { SessionRecord } from "../../sessions/types.js";
import { bindSandboxRequestPaths } from "../command-sandbox/request-authority.js";
import type { RuntimeConfig } from "../ports.js";
import type { RequestSessionStore } from "./session-store.js";
import type { RequestApprovalSnapshot } from "./approval-wait/snapshot.js";

/** Recovery must re-open the canonical session and verify the parked project identity. */
export async function prepareSandboxCommandPaths(input: {
  config?: RuntimeConfig; sessionId: string; requestId?: string; opened?: SessionRecord; store: RequestSessionStore;
  workingDirectory: string; onDispose: ToolRequestDisposer;
  resume?: Pick<RequestApprovalSnapshot, "sandboxProject" | "requestWorkingDirectory">;
}) {
  if (input.config?.toolSandboxEnabled !== true) return;
  const {resume, sessionId} = input;
  const session = resume ? await input.store.getSessionById?.(sessionId) ?? null : input.opened ?? null;
  return bindSandboxRequestPaths({runtimeDirectory: input.config.paths.runtimeDir, sessionId, session, requestId: input.requestId,
    requestWorkingDirectory: resume?.requestWorkingDirectory ?? input.workingDirectory,
    agentWorkDirectory: input.config.paths.agentWorkDir,
    onDispose: input.onDispose,
    ...(input.store.getSessionById ? {assertSessionLive: async () => {
      const current = await input.store.getSessionById!(sessionId);
      if (!current || current.id !== sessionId || current.project?.id !== session?.project?.id ||
          current.project?.directory !== session?.project?.directory) throw new Error("sandbox_session_unavailable");
    }} : {}),
    ...(resume ? {resume: {project: resume.sandboxProject}} : {})});
}
