import { describe, expect, test } from "vitest";
// @ts-expect-error Browser-only view has no declaration surface.
import { createConversationView } from "../../web-ui/app/components/conversation-view.js";
import { ContextElement } from "./support/composer-context-window-dom.js";
import { createPlanLifecycleHarness } from "./support/web-ui-plan-lifecycle-harness.js";

type Event = Record<string, unknown>;
type State = ReturnType<typeof createPlanLifecycleHarness>["state"];
const requestId = "request-1";
const statuses = [
  { role: "planner", phase: "planning", message: "Planning the delegated work...", title: "Planner" },
  { role: "worker", phase: "working", message: "Working on the delegated task...", title: "Worker" },
  { role: "reviewer", phase: "reviewing", message: "Auditing the recorded results...", title: "Reviewer" },
  { role: "supervisor", phase: "resuming", message: "Processing the delegated result...", title: "Supervisor" },
];
const modes = ["live", "restored-streaming", "restored-completed"] as const;
type Mode = typeof modes[number];

function progress(status: typeof statuses[number], eventSequence = 1): Event {
  return { type: "event", name: "runtime.state", stage: status.role, phase: status.phase,
    message: status.message, requestId, sessionId: "session-1", environment: "dev", generation: "one",
    eventSequence, seqNo: eventSequence };
}

async function ingress(events: Event[], mode: Mode) {
  const status = mode === "restored-completed" ? "completed" : "streaming";
  const harness = createPlanLifecycleHarness({ sessionId: "session-1", messages: [
    { id: "answer", role: "assistant", requestId, content: status === "completed" ? "Saved final answer" : "" }],
  requests: [{ requestId, status, events,
    lifecycle: { schemaVersion: 1, requestId, generation: "one", revision: 1, status } }] });
  if (mode === "live") for (const event of events) harness.realtime.handle(event);
  else await harness.conversationSession.openSession("session-1");
  return harness;
}

class ViewElement extends ContextElement {
  scrollTop = 0;
  open = false;
  set innerHTML(value: string) { this.textContent = value; }
  get innerHTML() { return this.textContent; }
}
function nodes(root: ContextElement, selector: string): ContextElement[] {
  return root.children.flatMap((node) => [
    ...(node.matches(selector) ? [node] : []), ...nodes(node, selector),
  ]);
}
function viewFor(state: State) {
  const documentRoot = { createElement: (tag: string) => new ViewElement(tag) };
  const messagesList = documentRoot.createElement("div");
  const view = createConversationView({
    dom: { messagesList, jumpToLatestButton: documentRoot.createElement("button") },
    documentRoot, viewport: {}, getMessages: () => state.messages,
    getActiveRequestId: () => state.activeRequestId, getActivityForMessage: () => ({ events: state.events }),
    getPendingApprovals: () => [], createApprovalCard: () => documentRoot.createElement("aside"),
    copyText: async () => undefined, notify() {}, showContextWindow: false, showReasoning: false,
    scrollBehavior: { afterRender() {} },
  });
  view.render();
  return { view, messagesList };
}

function expectNoGenericRows(root: ContextElement) {
  expect(nodes(root, ".conversation-work-event")).toHaveLength(0);
  for (const { message } of statuses) {
    expect(root.textContent.toLowerCase()).not.toContain(message.slice(0, -3));
  }
}

describe("timeline actions without decorative agent labels", () => {
  test.each(statuses.flatMap((status) => modes.map((mode) => ({ ...status, mode }))))(
    "keeps a standalone $role status out of the timeline ($mode)", async (status) => {
      const input = [progress(status)]; const before = structuredClone(input);
      const harness = await ingress(input, status.mode);
      const { messagesList } = viewFor(harness.state);
      expect(messagesList.querySelector(".conversation-work-timeline")).toBeNull();
      expectNoGenericRows(messagesList);
      if (status.mode === "restored-completed") expect(messagesList.textContent).toContain("Saved final answer");
      expect(harness.state.events).toHaveLength(1);
      expect(input).toEqual(before);
    },
  );

  test.each(modes)("keeps action owners accessible across role changes without visible chips (%s)", async (mode) => {
    const input = statuses.flatMap((status, index) => [
      progress(status, 2 * index + 1), { ...progress(status, 2 * index + 2), message: "Checking " + status.role },
    ]);
    const harness = await ingress(input, mode);
    const { view, messagesList } = viewFor(harness.state);
    function checkRows() {
      const labels = nodes(messagesList, ".conversation-work-attribution");
      expect(labels.map(node => node.textContent)).toEqual(statuses.map(status => status.title));
      expect(labels.every(node => node.classList.contains("sr-only"))).toBe(true);
      expect(nodes(messagesList, ".conversation-work-entry").map(row => row.dataset.role)).toEqual(statuses.map(s => s.role));
      expect(messagesList.querySelector(".conversation-work-role")).toBeNull();
      expect(messagesList.textContent).not.toContain("Performs assigned tasks");
    }
    checkRows();
    view.render();
    checkRows();
  });

  test.each(modes)("keeps successive Worker actions together and the full plan above the composer (%s)", async (mode) => {
    const item = { id: "read", title: "Check files", order: 1 };
    const plan = { summary: "Check both files", items: [{ ...item, status: "in_progress" }], completed: 0, total: 1 };
    const report = (sequence: number) => ({ ...progress(statuses[0]!, sequence), stage: "development_plan", phase: "updated",
      name: "Planner plan: 0/1 complete", message: undefined, plan });
    const read = (sequence: number, path: string) => ({ ...progress(statuses[1]!, sequence), name: "tool.completed",
      message: undefined, tool: "read_file", executorRole: "worker", executionId: path, ok: true, meta: { path } });
    const input = [progress(statuses[0]!), report(2), progress(statuses[1]!, 3), read(4, "first.css"),
      progress(statuses[0]!, 5), report(6), progress(statuses[1]!, 7), read(8, "second.js"),
      { ...report(9), name: "Planner completed: Check files", plan: undefined, item: { ...item, status: "done" },
        planTotal: 1, planCompleted: 1 }];
    const harness = await ingress(input, mode);
    const { messagesList } = viewFor(harness.state);
    expect(nodes(messagesList, ".conversation-work-attribution").map(label => label.dataset.role)).toEqual(["worker"]);
    expect(nodes(messagesList, ".conversation-work-entry").map(row => row.dataset.kind)).toEqual(["tool", "tool"]);
    const tools = nodes(messagesList, ".conversation-tool");
    expect(tools[0]?.textContent).toContain("first.css");
    expect(tools[1]?.textContent).toContain("second.js");
    expect(harness.plan()).toMatchObject({ completed: 1, total: 1, items: [{ id: "read", status: "done" }] });
  });

  test.each(modes)("keeps supervisor-owned plan progress in the composer during direct Worker delegation (%s)", async (mode) => {
    const item = { id: "read", title: "Check files", order: 1 };
    const report = (sequence: number) => ({ ...progress(statuses[1]!, sequence), stage: "development_plan",
      phase: "updated", message: undefined, name: "Plan update" });
    const input = [
      { ...report(1), phase: "created", plan: { completed: 0, total: 1, items: [{ ...item, status: "pending" }] } },
      { ...report(2), item: { ...item, status: "in_progress" } },
      { ...progress(statuses[1]!, 3), stage: undefined, name: "role.delegated", message: undefined,
        callerRole: "supervisor", callerCallId: "root", childRole: "worker", childCallId: "read-1", objective: "Read the file" },
      { ...progress(statuses[1]!, 4), name: "tool.completed", message: undefined, tool: "read_file",
        executorRole: "worker", executionId: "read-1", ok: true, meta: { path: "report.txt" } },
      { ...report(5), plan: { completed: 1, total: 1, items: [{ ...item, status: "done" }] } },
      { ...report(6), item: { ...item, status: "done" }, planTotal: 1, planCompleted: 1 },
    ];
    const harness = await ingress(input, mode);
    const { messagesList } = viewFor(harness.state);
    expect(nodes(messagesList, ".conversation-work-entry").map(row => row.dataset.kind)).toEqual(["delegation", "tool"]);
    expect(messagesList.textContent).toContain("report.txt");
    expect(harness.plan()).toMatchObject({ completed: 1, total: 1, items: [{ id: "read", status: "done" }] });
    expect(harness.state.events).toHaveLength(input.length);
  });

  test.each(modes)("keeps EA plans in the composer and the intervening command on the timeline (%s)", async (mode) => {
    const item = { id: "check", title: "Verify the project", order: 1 };
    const report = (sequence: number, name: string) => ({
      ...progress(statuses[3]!, sequence), name, stage: "development_plan", phase: "updated", message: undefined,
    });
    const input = [
      { ...report(1, "Planner plan: 0/1 complete"), phase: "created",
        plan: { completed: 0, total: 1, items: [{ ...item, status: "pending" }] } },
      { ...report(2, "Planner started: Verify the project"), item: { ...item, status: "in_progress" } },
      { ...progress(statuses[3]!, 3), name: "tool.completed", message: undefined, tool: "exec",
        presentationRole: "execution_agent", executorRole: "supervisor", executionId: "check-1", ok: true },
      { ...report(4, "Planner plan: 1/1 complete"),
        plan: { completed: 1, total: 1, items: [{ ...item, status: "done" }] } },
      { ...report(5, "Planner completed: Verify the project"), item: { ...item, status: "done" },
        planTotal: 1, planCompleted: 1 },
    ];
    const harness = await ingress(input, mode);
    const { messagesList } = viewFor(harness.state);
    expect(nodes(messagesList, ".conversation-work-entry").map(row => row.dataset.kind)).toEqual(["tool"]);
    expect(messagesList.textContent).toContain("Exec");
    expect(messagesList.textContent).not.toContain(item.title);
    expect(harness.plan()).toMatchObject({ completed: 1, total: 1, items: [{ id: "check", status: "done" }] });
    expect(harness.state.events).toHaveLength(input.length);
  });

  test("does not offer an empty timeline while only the composer has progress", async () => {
    const harness = await ingress([progress(statuses[0]!), {
      ...progress(statuses[0]!, 2), name: "planner.plan.created", stage: "development_plan",
      phase: "created", message: undefined, plan: { items: [{ title: "Check files", status: "pending" }] },
    }], "live");
    expect(harness.plan()?.items).toHaveLength(1);
    expect(viewFor(harness.state).messagesList.querySelector(".conversation-work-timeline")).toBeNull();
  });

  test("retains actual errors, authored text and tool details without chips", async () => {
    const input = [progress(statuses[1]!, 1), {
      ...progress(statuses[1]!, 2), name: "tool.completed", message: undefined,
      tool: "read_file", executionId: "read-1", executorRole: "worker", ok: true,
      meta: { path: "report.txt", outputPreview: "Recorded tool result" },
    }, { ...progress(statuses[2]!, 3), message: "Checking the requested report" },
    progress(statuses[3]!, 4), { ...progress(statuses[3]!, 5), ok: false, error: "Report unavailable" }];
    const harness = await ingress(input, "live");
    harness.state.messages.push({ id: "authored-update", role: "assistant", kind: "user_interaction", requestId,
      text: statuses[2]!.message, streaming: false, eventSequence: 6 });
    const { messagesList } = viewFor(harness.state);
    expect(nodes(messagesList, ".conversation-work-attribution").map(label => label.dataset.role))
      .toEqual(["worker", "reviewer", "supervisor"]);
    expect(messagesList.textContent).toContain("Checking the requested report");
    expect(messagesList.textContent).toContain("Report unavailable");
    expect(messagesList.textContent).toContain("Recorded tool result");
    expect(nodes(messagesList, ".conversation-tool")).toHaveLength(1);
    expect(nodes(messagesList, ".conversation-work-message").some((node) => node.textContent.includes(statuses[2]!.message))).toBe(true);
  });
});
