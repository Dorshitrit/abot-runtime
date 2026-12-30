import { isDeepStrictEqual } from "node:util";
import type { AgentMission, AgentState } from "./agent-records.js";
import { agentNeedsNewBudget } from "./conversation-availability.js";
import { routingTargets } from "./routing-targets.js";
import { currentReturnedWorkAttempt } from "./work-result-context.js";
import type { AgentWorkspaceCommand } from "./workspace-commands.js";
import type { AgentWorkAttempt } from "./workspace-records.js";

export const DIRECT_WORK_REASON = "Deliver the work session's reply directly.";
export const DIRECT_WORK_DELIVERY = "Delivered the work session's reply to the user.";

function isOwnedDirectSession(beforeWork: AgentState, attempt: AgentWorkAttempt): boolean {
  const id = attempt.request.sessionId;
  if (attempt.mode === "new") return !beforeWork.attempts.some(entry => entry.request.sessionId === id);
  return routingTargets(beforeWork, attempt.agentId, []).sessions.some(target => !target.recallOnly && target.sessionId === id);
}

/** Only the user's own unchanged request can have its public response relayed verbatim. */
function isOriginalAssignment(state: AgentState, mission: AgentMission, attempt: AgentWorkAttempt): boolean {
  const messages = state.messages.filter(entry => entry.missionId === mission.id);
  const origin = messages[0];
  if (messages.length !== 1 || !origin || origin.agentId !== mission.agentId || origin.source !== null) return false;
  if (origin.role !== "user" || origin.purpose !== "request" || origin.inputIntent !== "auto" || origin.text !== mission.objective) return false;
  const traces = state.responsibility.filter(entry => entry.missionId === mission.id);
  const trace = traces[0];
  if (traces.length !== 1 || !trace?.accepted || trace.plan.reason !== DIRECT_WORK_REASON) return false;
  if (trace.plan.evidenceIds.length || trace.plan.metCriteriaIds.length) return false;
  const calls = state.invocations.filter(entry => entry.missionId === mission.id && entry.stage !== "progress_report");
  const choice = calls[0];
  if (calls.length !== 1 || !choice?.usage || choice.status !== "settled" || choice.id !== trace.invocationId) return false;
  if (choice.agentId !== mission.agentId || choice.agentRevision !== attempt.agentRevision || choice.missionRevision !== mission.revision) return false;
  const beforeWork = { ...state, attempts: state.attempts.filter(entry => entry.id !== attempt.id) };
  return attempt.request.assignment === origin.text && isOwnedDirectSession(beforeWork, attempt);
}

/** Deliver one public reply. No semantic claim about criteria is inferred from a terminal status. */
export function directWorkReplyCommand(state: AgentState, mission: AgentMission, attempt: AgentWorkAttempt):
  Extract<AgentWorkspaceCommand, { kind: "publish_recorded_work_result" }> | undefined {
  if (mission.status !== "active" || mission.revision !== 1 || mission.usage.attempts !== 1) return;
  if (mission.limits && (mission.usage.modelCalls > mission.limits.maxModelCalls || mission.usage.totalTokens > mission.limits.maxTotalTokens)) return;
  if (state.deletingAgentIds.includes(mission.agentId) || agentNeedsNewBudget(state, mission.id)) return;
  if (state.mailbox.some(entry => entry.missionId === mission.id)) return;
  if (!isDeepStrictEqual(currentReturnedWorkAttempt(state, mission), attempt)) return;
  if (attempt.result?.status !== "completed" || attempt.result.error !== null || !attempt.result.receiptId?.trim()) return;
  if (!attempt.result.output?.trim() || !isOriginalAssignment(state, mission, attempt)) return;
  return { kind: "publish_recorded_work_result", agentId: mission.agentId, missionId: mission.id,
    missionRevision: mission.revision, attemptId: attempt.id, reason: DIRECT_WORK_DELIVERY };
}
