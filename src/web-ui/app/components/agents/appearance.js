import { escapeHtml as html, escapeAttribute as attr } from "../../lib/text-format.js";
import { dashboardTimePresentation } from "../../lib/dashboard-presentation.js";
import { dashboardIcon } from "../dashboard/icons.js";
import { currentAgentNotice } from "./agent-notices.js";
import { AGENT_COLORS } from "./onboarding-options.js";
export function agentColor(agent) {
  if (agent.id === "abot") return "#91efde";
  const key = String(agent.definition?.icon || "").replace("pebbles-", "");
  return Object.hasOwn(AGENT_COLORS, key) ? AGENT_COLORS[key] : AGENT_COLORS.blue;
}
export function renderAgentPortrait(agent) {
  return `<span class="agents-orb" aria-hidden="true" style="--agent-color:${agentColor(agent)}">
    <span class="agents-eyes"><span></span><span></span></span>
  </span>`;
}
export function agentStatusLabel(agent, compact = false) {
  if (agent.status === "archived") return "Archived";
  const status = agent.workStatus || agent.activityStatus || agent.status;
  if (status === "awaiting_approval") return compact ? "Approval" : "Waiting for approval";
  if (status === "awaiting_user_decision") return compact ? "Decision" : "Waiting for your decision";
  return ({ thinking: "Thinking", working: "Working", failed: "Needs attention" })[status] || "Ready";
}
export function agentIsWorking(agent) {
  if (!agent.hasWork || agent.mission?.status !== "active") return false;
  const status = agent.workStatus || agent.activityStatus || agent.status;
  return status === "working" || status === "thinking";
}
function singleAgentUpdate(agent, notice) {
  if (notice?.kind === "thinking") return "";
  const publicUpdate = notice?.kind === "work" || notice?.kind === "reply";
  const message = publicUpdate ? notice.text : agent.latestAgentMessage;
  if (!message) return "";
  const time = dashboardTimePresentation(publicUpdate ? notice.createdAt : agent.latestAgentMessageAt);
  const age = time ? `<time datetime="${attr(time.dateTime)}" title="${attr(time.title)}">${html(time.label)}</time>` : "";
  return `<span class="agents-latest"><bdi dir="auto">${html(message)}</bdi>${age}</span>`;
}

function chatActionLabel(agent, notice) {
  if (notice?.kind === "approval") return "Review";
  const hasConversation = agent.latestAgentMessage || agent.mission || agent.sessionCount || notice;
  return hasConversation ? "Open chat" : "Start chat";
}

export function renderAgentButton(agent, { single = false } = {}) {
  const notice = currentAgentNotice(agent);
  const classes = ["agents-bar-agent"];
  if (agentIsWorking(agent)) classes.push("is-working");
  if (notice?.kind === "approval") classes.push("needs-approval");
  if (["awaiting_user_decision", "failed"].includes(agent.workStatus)) classes.push("needs-attention");
  if (notice?.kind === "reply") classes.push("is-unread");
  const unread = notice?.kind === "reply" ? " · Unread reply" : "";
  const name = agent.definition.name;
  const label = chatActionLabel(agent, notice);
  const icon = notice?.kind === "approval" ? "failed" : "conversations";
  const action = single ? `<span class="agents-bar-action">${dashboardIcon(icon)}${label}</span>` : "";
  return `<button type="button" class="${classes.join(" ")}" data-agent-id="${attr(agent.id)}"
    aria-label="${attr(name)} — ${attr(agentStatusLabel(agent))}${unread} · ${label}" aria-pressed="false" style="--agent-color:${agentColor(agent)}">
    ${renderAgentPortrait(agent)}
    <span class="agents-bar-info">
      <span class="agents-bar-label"><bdi class="agents-name" dir="auto">${html(name)}</bdi><small>${html(agentStatusLabel(agent, !single))}</small></span>
      ${single ? singleAgentUpdate(agent, notice) : ""}
    </span>${action}
  </button>`;
}
export function agentHoverWork(agent) {
  if (agent.mission?.status !== "active") return null;
  if (agent.workStatus === "awaiting_approval") return { label: "Waiting for approval", text: "" };
  if (!agentIsWorking(agent)) return null;
  const objective = agent.mission.objective?.trim();
  if (!objective || objective === agent.latestAgentMessage) return null;
  return { label: "Working on", text: objective };
}
