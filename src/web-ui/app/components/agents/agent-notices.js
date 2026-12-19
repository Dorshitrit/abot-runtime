/** A public work update belongs to one mission. A newer reply from that
 * mission may supersede it, but old responses never displace current work. */
export function currentAgentNotice(agent) {
  const mission = agent.mission;
  const active = mission?.status === "active";
  if (active && agent.workStatus === "awaiting_approval") {
    const target = agent.approvalAttention?.targets?.find(item => item.agentId !== agent.id);
    return {
      kind: "approval", missionId: mission.id, createdAt: mission.updatedAt || mission.createdAt || "",
      text: target ? `${target.agentName} needs your approval` : "Waiting for your approval",
    };
  }
  const reply = agent.latestUnreadReply;
  const activity = active ? currentActivity(agent) : null;
  if (!reply?.text?.trim()) return activity;
  if (!activity) return { ...reply, kind: "reply" };
  if (activity.missionId !== reply.missionId) return activity;
  if (Date.parse(reply.createdAt) >= Date.parse(activity.createdAt)) return { ...reply, kind: "reply" };
  return activity;
}

function currentActivity(agent) {
  if (!["thinking", "working"].includes(agent.workStatus)) return null;
  const update = agent.latestWorkUpdate;
  if (update?.text?.trim() && update.missionId === agent.mission.id) return { ...update, kind: "work" };
  if (agent.workStatus !== "thinking" || agent.hasWork || !agent.thinkingSince) return null;
  return { kind: "thinking", missionId: agent.mission.id, createdAt: agent.thinkingSince, text: "Thinking…" };
}
