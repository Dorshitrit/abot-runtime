import type { AgentRecord, AgentState } from "./agent-records.js";
import { agentWorkSessions } from "./agent-work-binding.js";
import type { AgentApplicationDetail, AgentPeerSummary } from "./application-contracts.js";
import { isAgentMissionOpen } from "./workspace-state.js";
import type { AgentWorkAttempt } from "./workspace-records.js";

type SessionTarget = Readonly<{ key: string; sessionId: string; description: string; recallOnly?: true }>;
type PeerTarget = Readonly<{ key: string; agentId: string; description: string }>;
type PeerAvailability = Pick<AgentApplicationDetail, "agent" | "status" | "isDeleting">;
const permissionRank = { ask: 0, full_access: 1, full_plus: 2 };

/** Routing is a snapshot. The coordination port checks current authority again before admission. */
export function peerDelegationAllowance(senderMode: AgentRecord["definition"]["toolPermissionMode"], receiver: PeerAvailability) {
  if (receiver.agent.status !== "active" || receiver.isDeleting) return "agents_peer_busy";
  if (receiver.status !== "idle" && receiver.status !== "failed") return "agents_peer_busy";
  const { toolPermissionMode, defaultLimits } = receiver.agent.definition;
  if (permissionRank[toolPermissionMode] > permissionRank[senderMode]) return "agents_peer_permission_escalation";
  return defaultLimits ?? null;
}

function preview(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  return trimmed.slice(0, limit - 1) + "…";
}

function peerTargets(state: AgentState, sender: AgentRecord, peers: readonly AgentPeerSummary[]): PeerTarget[] {
  if (sender.id !== "abot") return [];
  const available = new Map(state.agents.map(agent => [agent.id, agent]));
  const busy = new Set(state.missions.filter(isAgentMissionOpen).map(mission => mission.agentId));
  const targets: PeerTarget[] = [];
  for (const peer of peers) {
    if (targets.length === 32) break;
    const agent = available.get(peer.id);
    if (!agent || agent.id === sender.id || busy.has(agent.id)) continue;
    const receiver = { agent, status: peer.status, isDeleting: state.deletingAgentIds.includes(agent.id) };
    if (typeof peerDelegationAllowance(sender.definition.toolPermissionMode, receiver) === "string") continue;
    const description = [agent.definition.name, preview(peer.purpose, 240), peer.preferredOutputs?.join(", "), preview(peer.notes ?? "", 120)]
      .filter(Boolean).join(" · ");
    targets.push({ key: `peer_${targets.length + 1}`, agentId: agent.id, description: preview(description, 500) });
    available.delete(agent.id);
  }
  return targets;
}

function hasBoundSessionReceipt(attempt: AgentWorkAttempt, agentId: string): boolean {
  if (attempt.agentId !== agentId || attempt.request.agentId !== agentId) return false;
  if (attempt.request.attemptId !== attempt.id || attempt.request.missionId !== attempt.missionId) return false;
  if (attempt.status !== "settled" || attempt.userResolved || !attempt.claimId) return false;
  if (!attempt.result?.receiptId?.trim()) return false;
  return ["completed", "failed", "cancelled"].includes(attempt.result.status);
}

/** An association is reserved before dispatch. Only a measured ordinary receipt establishes use. */
function workTargets(state: AgentState, owner: AgentRecord): SessionTarget[] {
  const agentId = owner.id;
  const owned = new Set(agentWorkSessions(state, owner, "route").map(session => session.sessionId));
  if (!owned.size) return [];
  const missions = state.missions.filter(mission => mission.agentId === agentId);
  const objectives = new Map(missions.map(mission => [mission.id, mission.objective.trim()]));
  const history = new Map<string, { first: string; latest: string; recallOnly?: true }>();

  // The append order reflects dispatch order. A late usage correction must not promote an old session.
  for (const attempt of state.attempts) {
    const { sessionId } = attempt.request;
    if (!owned.has(sessionId)) continue;
    const objective = objectives.get(attempt.missionId);
    if (!objective || !hasBoundSessionReceipt(attempt, agentId)) {
      owned.delete(sessionId);
      history.delete(sessionId);
      continue;
    }
    const prior = history.get(sessionId);
    if (!attempt.result?.usage) {
      // A confirmed cancellation may have no usage receipt. Keep earlier verified
      // results available to read, without granting continuation or citing the stop.
      if (prior && attempt.mode === "continue" && attempt.result?.status === "cancelled") {
        history.set(sessionId, { ...prior, recallOnly: true });
      } else {
        owned.delete(sessionId);
        history.delete(sessionId);
      }
      continue;
    }
    const first = prior?.first ?? objective;
    history.delete(sessionId);
    history.set(sessionId, { first, latest: objective, ...(prior?.recallOnly && { recallOnly: true }) });
  }
  return [...history].slice(-24).reverse().map(([sessionId, { first, latest, recallOnly }], index) => ({
    key: `work_${index + 1}`, sessionId, ...(recallOnly && { recallOnly }),
    description: first === latest ? preview(first, 500) : `${preview(first, 240)} → ${preview(latest, 240)}`,
  }));
}

/** Resolve keys only against this snapshot. Only keys and descriptions belong in model input. */
export function routingTargets(state: AgentState, agentId: string, peers: readonly AgentPeerSummary[]): Readonly<{
  sessions: readonly SessionTarget[]; peers: readonly PeerTarget[];
}> {
  const owner = state.agents.find(agent => agent.id === agentId);
  if (owner?.status !== "active" || state.deletingAgentIds.includes(agentId)) return { sessions: [], peers: [] };
  return { sessions: workTargets(state, owner), peers: peerTargets(state, owner, peers) };
}
