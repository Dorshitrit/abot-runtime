import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readAgentState } from "./state-validation.js";

/** Client presentation uses the Agent-owned index; ordinary session execution is unchanged. */
async function readSessionOwners(runtimeDir: string) {
  let bytes: string;
  try { bytes = await readFile(join(runtimeDir, "agents", "state.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  return readAgentState(JSON.parse(bytes));
}

export async function ownsAgentWebSession(runtimeDir: string, agentId: string, sessionId: string): Promise<boolean> {
  const state = await readSessionOwners(runtimeDir);
  if (!state || state.deletingAgentIds.includes(agentId)) return false;
  return state.sessions.some(entry => entry.sessionId === sessionId && entry.agentId === agentId);
}

export async function readAgentAssociations(runtimeDir: string): Promise<Readonly<{sessionIds: ReadonlySet<string>; requestIds: ReadonlySet<string>}>> {
  const state = await readSessionOwners(runtimeDir);
  if (!state) return { sessionIds: new Set(), requestIds: new Set() };
  return { sessionIds: new Set(state.sessions.map((entry) => entry.sessionId)), requestIds: new Set(state.attempts.map((entry) => entry.request.requestId)) };
}

export async function readAgentSessionIds(runtimeDir: string): Promise<ReadonlySet<string>> {
  return (await readAgentAssociations(runtimeDir)).sessionIds;
}

export async function assertOrdinaryWebSession(runtimeDir: string, sessionId: string): Promise<void> {
  const owned = await readAgentSessionIds(runtimeDir);
  if (owned.has(sessionId) || owned.has(sessionId.trim())) throw new Error("agent_session_requires_agents_workspace");
}

export async function assertCanResetAgentSessions(runtimeDir: string): Promise<void> {
  const ids = await readAgentSessionIds(runtimeDir).catch(() => { throw new Error("agent_session_index_unavailable"); });
  if (ids.size) throw new Error("agents_sessions_prevent_bulk_reset");
}
