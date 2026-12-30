import type { AgentDefinition, AgentRecord, AgentState } from "./agent-records.js";
import type { AgentWorkRequest } from "./application-contracts.js";
import { isAgentMissionOpen } from "./workspace-state.js";

/** Bind only explicitly approved settings. Omitted fields preserve legacy attempt identities. */
export function agentWorkConfiguration(definition: AgentDefinition) {
  const { modelProfileId, toolPermissionMode, projectId, onboarding } = definition;
  return {
    modelProfileId, toolPermissionMode,
    ...(projectId ? { projectId } : {}),
    ...(onboarding?.workGuidance === true ? { workGuidance: onboarding.notes } : {}),
  };
}

export function matchesAgentWorkConfiguration(request: AgentWorkRequest, definition: AgentDefinition) {
  const expected = agentWorkConfiguration(definition);
  return request.modelProfileId === expected.modelProfileId && request.toolPermissionMode === expected.toolPermissionMode &&
    request.projectId === expected.projectId && request.workGuidance === expected.workGuidance;
}

/** New project sessions share files, so a change in saved guidance can start a clean conversation.
 * Projectless files, by contrast, survive only in their original session. */
export function agentWorkSessions(state: AgentState, agent: AgentRecord, scope: "route" | "owned" = "owned") {
  const { projectId, workGuidance } = agentWorkConfiguration(agent.definition);
  const seen = new Set<string>();
  const excluded = new Set<string>();
  const delegated = new Set(state.messages.filter(message => message.agentId === agent.id && (message.source || message.role === "abot"))
    .map(message => message.missionId));
  const current = state.missions.find(mission => mission.agentId === agent.id && isAgentMissionOpen(mission));
  const peerMission = current && delegated.has(current.id) ? current.id : undefined;
  for (const { request, missionId } of state.attempts) {
    if (request.agentId !== agent.id) continue;
    seen.add(request.sessionId);
    const sameConversation = peerMission ? missionId === peerMission : !delegated.has(missionId);
    if (request.projectId !== projectId || (projectId && request.workGuidance !== workGuidance) ||
        ((scope === "route" || projectId) && !sameConversation))
      excluded.add(request.sessionId);
  }
  // A legacy association without an attempt can only belong to the projectless workspace.
  return state.sessions.filter(session => session.agentId === agent.id && !excluded.has(session.sessionId) &&
    (!projectId || seen.has(session.sessionId)));
}
