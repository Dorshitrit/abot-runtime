import { expect, test, vi } from "vitest";
import type { AgentAttentionPage } from "../../runtime/agents/attention.js";
import { createAgentReplyObserver, type AgentNotificationInbox } from "./agent-chat-notifications.js";

const openedAt = 10_000;
type ReadAttention = Parameters<ReturnType<typeof createAgentReplyObserver>>[0];

function reply(messageId: string, createdAt: number): AgentAttentionPage["entries"][number] {
  return {
    agentId: "agent", agentName: "Agent", missionId: messageId, messageId,
    createdAt, kind: "reply", text: "A committed reply", recovery: null,
  };
}

function page(revision: number, entries: AgentAttentionPage["entries"], messages = entries.length): AgentAttentionPage {
  return { revision, entries, cursors: messages ? [{ agentId: "agent", messages, traces: 0 }] : [] };
}

function inbox() {
  return {
    recordAgentReply: vi.fn<AgentNotificationInbox["recordAgentReply"]>(async () => {}),
    unreadAgentReplies: vi.fn(async () => []),
    forgetAgentReplies: vi.fn(async () => {}),
    readAgentReplies: vi.fn(async () => {}),
  } satisfies AgentNotificationInbox;
}

test("startup replay is quiet while replies created since opening stay live", async () => {
  const notifications = inbox();
  const observe = createAgentReplyObserver("prod", notifications, openedAt);
  await observe(async () => page(1, [reply("old", openedAt - 1), reply("current", openedAt)]));
  expect(notifications.recordAgentReply.mock.calls.map(([item, historical]) =>
    [item.agentSource.messageId, historical])).toEqual([["old", true], ["current", false]]);
});

test.each([false, true])("a new reply after clock rollback stays live (empty startup: %s)", async (empty) => {
  const notifications = inbox();
  const observe = createAgentReplyObserver("prod", notifications, openedAt);
  const initial = page(1, empty ? [] : [reply("old", openedAt - 1)]);
  await observe(async () => initial);
  const read = vi.fn<ReadAttention>(async () => page(2, [reply("new", openedAt - 650)], initial.cursors.length + 1));
  await observe(read);
  expect(read.mock.calls[0]?.[0]).toEqual(initial.cursors);
  expect(notifications.recordAgentReply).toHaveBeenLastCalledWith(
    expect.objectContaining({ agentSource: expect.objectContaining({ messageId: "new" }) }), false,
  );
});

test("partial startup persistence retries old replies quietly but admits a new backdated reply", async () => {
  const notifications = inbox();
  notifications.recordAgentReply.mockResolvedValueOnce().mockRejectedValueOnce(new Error("disk unavailable"));
  const observe = createAgentReplyObserver("prod", notifications, openedAt);
  const oldReplies = [reply("old-a", openedAt - 200), reply("old-b", openedAt - 100)];
  const read = vi.fn<ReadAttention>(async () => page(1, oldReplies));
  await expect(observe(read)).rejects.toThrow("disk unavailable");
  read.mockResolvedValueOnce(page(2, [...oldReplies, reply("new", openedAt - 650)]));
  await observe(read);
  expect(read.mock.calls.map(([cursors]) => cursors)).toEqual([[], []]);
  expect(notifications.recordAgentReply.mock.calls.map(([item, historical]) =>
    [item.agentSource.messageId, historical])).toEqual([
      ["old-a", true], ["old-b", true], ["old-a", true], ["old-b", true], ["new", false],
    ]);
  expect(notifications.recordAgentReply.mock.calls[0]![0].id)
    .toBe(notifications.recordAgentReply.mock.calls[2]![0].id);
});
