import { expect, test } from "vitest";
// @ts-expect-error Browser-only module.
import { groupConversationProgress, progressContent, receivedTaskRows, renderProgress } from "../../web-ui/app/components/agents/conversation-progress.js";
// @ts-expect-error Browser-only module.
import { createAgentTimeline } from "../../web-ui/app/components/agents/conversation-timeline.js";
// @ts-expect-error Browser-only module.
import { renderAgentTaskState, renderAgentStop } from "../../web-ui/app/components/agents/conversation.js";
// @ts-expect-error Browser-only module.
import { agentResponseStatus } from "../../web-ui/app/components/agents/response-status.js";

function report(id: number, missionId = "work", sourceAgentName = "") {
  return { key: "progress:" + id, update: true, value: {
    id: String(id), missionId, sourceAgentName, text: "Update " + id, createdAt: new Date(id * 1000).toISOString(),
  } };
}

test("one live preview for successive reports, including delegated work, keeps the full ordered history", () => {
  const items = [report(1), report(2, "work", "Scout"), report(3, "work", "Research")];
  const [row] = groupConversationProgress(items, "work");
  expect(row.live).toBe(true);
  const output = progressContent(row, "ABot");
  expect(output.summary).toContain("3 updates");
  expect(output.summary).toContain("Research");
  expect(output.summary).toContain("Update 3");
  expect(output.summary).not.toContain("Update 2");
  expect(output.history).toMatch(/ABot[\s\S]*Update 1[\s\S]*Scout[\s\S]*Update 2[\s\S]*Research[\s\S]*Update 3/);
  expect(items[0]).not.toHaveProperty("reports");
  const [closed] = groupConversationProgress(items, undefined);
  expect(progressContent(closed, "ABot").summary).not.toContain("Update 3");
});

test("messages, other missions and unbound reports are hard boundaries", () => {
  const reply = { key: "message:1", value: { text: "Reply" }, update: false };
  const items = [report(1), report(2), reply, report(3), report(4, "other"), report(5, ""), report(6, "")];
  const rows = groupConversationProgress(items, "work");
  expect(rows.map((row: {key: string}) => row.key)).toEqual([
    "progress:1", "message:1", "progress:3", "progress:4", "progress:5", "progress:6",
  ]);
  expect(rows.some((row: {live?: boolean}) => row.live)).toBe(false);
  expect(groupConversationProgress([report(1), reply], "work")[0].live).toBeFalsy();
});

const received = { missionId: "work", from: "ABot", receivedAt: new Date(1000).toISOString(), status: "received" };

test("a delegated task appears without messages, then joins only its Activity and updates in place on delivery", () => {
  const summary = { innerHTML: "" }, history = { innerHTML: "" };
  let visible: { tag: string; innerHTML: string; open?: boolean } | null = null;
  const current = () => visible;
  const timeline = createAgentTimeline({
    ownerDocument: { createElement: (tag: string) => ({
      tag, innerHTML: "", nextSibling: null, remove() { visible = null; },
      querySelector: (query: string) => query === "summary" ? summary : history,
    }) },
    get firstChild() { return visible; },
    insertBefore(node: NonNullable<typeof visible>) { expect(visible).toBeNull(); visible = node; },
  });
  const poll = (status: string, updates: ReturnType<typeof report>["value"][] = []) =>
    timeline.render([], updates, "Scout", false, { receivedDelegations: [{ ...received, status }] });
  poll("received");
  expect(current()?.tag).toBe("div");
  expect(current()?.innerHTML).toContain("Task received from <bdi>ABot</bdi>");
  expect(current()?.innerHTML).not.toMatch(/Activity|Reply sent|agents-message/);
  const updates = [report(1).value, report(2).value];
  poll("received", updates);
  const disclosure = current()!;
  expect(disclosure.tag).toBe("details");
  disclosure.open = true;
  expect(summary.innerHTML).toContain("Task received from");
  poll("reply_sent", updates);
  expect(current()).toBe(disclosure);
  expect(disclosure.open).toBe(true);
  expect(summary.innerHTML).toContain("Task from <bdi>ABot</bdi> · Reply sent");
  expect(summary.innerHTML).toContain("2 updates");
  expect(history.innerHTML).not.toMatch(/Task from|Reply sent/);
  timeline.render([], [], "Scout", false);
  expect(current()).toBeNull();
});

test.each([["cancelled", "Cancelled"], ["stopped", "Stopped"], ["unknown", "Status unknown"]])(
  "a %s delegation escapes the sender and never asserts successful execution", (status, label) => {
    const delivery = { ...received, from: "<img> & שלום", status, text: "private assignment", report: "private reply" };
    const receipts = receivedTaskRows([received, delivery]);
    expect(receipts).toHaveLength(1);
    const [row] = groupConversationProgress([...receipts, report(2)], undefined);
    const { summary, history } = progressContent(row, "Scout");
    expect(summary).toContain(label);
    expect(summary).toContain("<bdi>&lt;img&gt; &amp; שלום</bdi>");
    expect(summary + history).not.toMatch(/<img>|private|Reply sent|completed|success/i);
  },
);

test("receipts never attach to another mission or move past direct chat to reach a later report", () => {
  const [receipt] = receivedTaskRows([received]);
  const message = { key: "message:1", value: { text: "Question", missionId: "work" }, update: false };
  for (const boundary of [report(2, "other"), message]) {
    const rows = groupConversationProgress([receipt, boundary, report(3)], "work");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe(receipt);
    expect(rows[1].delegation).toBeUndefined();
    expect(rows[2].delegation).toBeUndefined();
    expect(rows[2].live).toBe(true);
  }
});

test("polls preserve the user's open disclosure and escape report content and source names", () => {
  const summary = { innerHTML: "" }, history = { innerHTML: "" };
  const node = { open: true, querySelector: (query: string) => query === "summary" ? summary : history };
  const item = report(2, "work", "<script>");
  item.value.text = "<img src=x> & שלום";
  const [row] = groupConversationProgress([report(1), item], "work");
  expect(renderProgress({}, { node }, row, "ABot")).toBe(node);
  expect(node.open).toBe(true);
  for (const view of [summary, history]) {
    expect(view.innerHTML).toContain("&lt;script&gt;");
    expect(view.innerHTML).toContain("&lt;img src=x&gt; &amp; שלום");
    expect(view.innerHTML).toContain('dir="auto"');
    expect(view.innerHTML).not.toMatch(/<img|<script/);
  }
});

test("a live report avoids duplicate captions and leaves stop, new input and distinct objectives visible", () => {
  const detail = { agent: { id: "a" }, status: "working", hasWork: true,
    mission: { id: "work", objective: "My request", status: "active" },
    messages: [{ agentId: "a", role: "user", source: null, missionId: "work", text: "My request", createdAt: new Date(0).toISOString() }],
    updates: [report(1).value] };
  expect(renderAgentTaskState(detail)).toBe("");
  expect(agentResponseStatus(detail)).toBe("");
  expect(renderAgentStop(detail)).toContain("Stop current task");
  expect(agentResponseStatus(detail, "next")).toBe("Sending…");
  detail.mission.objective = "";
  expect(renderAgentTaskState(detail)).toBe("");
  detail.mission.objective = "Earlier task";
  expect(renderAgentTaskState(detail)).toContain("Earlier task");
  detail.messages[0]!.createdAt = new Date(2000).toISOString();
  expect(agentResponseStatus(detail)).toBe("Working on your task…");
});
