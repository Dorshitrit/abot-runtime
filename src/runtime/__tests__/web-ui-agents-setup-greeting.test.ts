import { expect, test } from "vitest";
// @ts-expect-error Browser-only module.
import { createAgentTimeline } from "../../web-ui/app/components/agents/conversation-timeline.js";
// @ts-expect-error Browser-only module.
import { agentResponseStatus } from "../../web-ui/app/components/agents/response-status.js";

const createdAt = "2026-12-29T17:00:00.000Z";
const idle = { status: "idle", setupGreetingPending: true, agent: { id: "a", status: "active" } };

function fixture() {
  const rows: Row[] = [];
  class Row {
    author = { textContent: "" };
    constructor(readonly html: string) {}
    querySelectorAll() { return []; }
    querySelector() { return this.author; }
    get nextSibling(): Row | null { return rows[rows.indexOf(this) + 1] ?? null; }
    remove() { rows.splice(rows.indexOf(this), 1); }
  }
  const template = { innerHTML: "", get content() { return { firstElementChild: new Row(this.innerHTML) }; } };
  const timeline = createAgentTimeline({
    ownerDocument: { createElement: () => template },
    get firstChild() { return rows[0] ?? null; },
    insertBefore(row: Row, next: Row | null) { rows.splice(next ? rows.indexOf(next) : rows.length, 0, row); },
  });
  return { rows, timeline };
}

test("a chat-only reply shows the absence of a new check next to the sender without changing the message", () => {
  const {rows, timeline} = fixture();
  timeline.render([{id:"past",role:"assistant",text:"Reported earlier.",createdAt,noNewCheck:true},
    {id:"fresh",role:"assistant",text:"New result.",createdAt}], [], "Scout");
  expect(rows[0]!.author.textContent).toBe("Scout · No new check");
  expect(rows[0]!.html).toContain("Reported earlier.");
  expect(rows[1]!.author.textContent).toBe("Scout");
});

test("a real setup greeting uses the ordinary assistant renderer exactly once and stays separate from a same-ID message", () => {
  const { rows, timeline } = fixture();
  const greeting = { createdAt, text: "שלום **דור** <script>bad()</script> [unsafe](javascript:alert(1))" };
  const messages = [{ id: "setup", text: "My message", role: "user", createdAt: "2026-12-29T17:01:00.000Z" }];
  timeline.render(messages, [], "Scout", false);
  timeline.render(messages, [], "Scout", false, { greeting });
  const row = rows[0]!;
  expect(row.author.textContent).toBe("Scout");
  expect(row.html).toContain("שלום <strong>דור</strong>");
  expect(row.html).toContain("&lt;script&gt;");
  expect(row.html).not.toMatch(/<script|href="javascript:/);
  expect(row.html).toContain('dir="auto"');
  expect(rows[1]!.html).toContain("My message");
  timeline.render(messages, [], "Scout", false, { greeting });
  expect(rows).toHaveLength(2);
  expect(rows[0]).toBe(row);
  expect(messages).toHaveLength(1);
});

test("a missing, empty, malformed or legacy marker never invents an assistant reply", () => {
  const { rows, timeline } = fixture();
  for (const greeting of [undefined, { createdAt, language: "he" }, { createdAt, text: " " }, { createdAt, text: {} }]) {
    timeline.render([], [], "Scout", false, { greeting });
  }
  expect(rows).toHaveLength(0);
});

test("typing is transient and never replaces higher-priority activity or a saved greeting", () => {
  expect(agentResponseStatus(idle)).toBe("Typing…");
  expect(agentResponseStatus({ ...idle, mission: { status: "completed" } })).toBe("Typing…");
  for (const change of [
    { setupGreetingPending: false }, { setupGreetingPending: undefined }, { hasWork: true },
    { status: "awaiting_approval" }, { approvals: [{}] }, { status: "failed" }, { isDeleting: true },
    { mission: { status: "awaiting_user_decision" } }, { pendingUserQuestionId: "q" },
    { agent: { ...idle.agent, setupGreeting: { createdAt, text: "Hello" } } },
  ]) expect(agentResponseStatus({ ...idle, ...change })).toBe("");
  expect(agentResponseStatus(idle, "sending")).toBe("Sending…");
  expect(agentResponseStatus({ ...idle, status: "working", hasWork: true, mission: { id: "work", status: "active" },
    messages: [{ agentId: "a", role: "user", missionId: "work", source: null }] })).toBe("Working on your task…");
});
