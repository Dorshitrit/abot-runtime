import { describe, expect, test, vi } from "vitest";
import { createConversationWorkTimeline, type ConversationWorkTimelineInput } from "../../web-ui/app/components/conversation-work-timeline.js";
import { buildConversationActivityModel } from "../../web-ui/app/components/conversation-activity.js";
import { projectToolActivityEvent } from "../../web-ui/app/lib/tool-activity-event.js";
import { eventTone, formatEventDetail, formatEventLabel } from "../../web-ui/app/lib/event-presentation.js";
import type { CommandResult } from "../../web-ui/app/services/runtime-web-client.js";
import { ContextElement } from "./support/composer-context-window-dom.js";

class TimelineElement extends ContextElement {
  open = false;
  title = "";
  set innerHTML(value: string) { this.textContent = value; }
  get innerHTML() { return this.textContent; }
  override appendChild(child: ContextElement) {
    const previous = child.parentElement;
    if (previous) previous.children.splice(previous.children.indexOf(child), 1);
    return super.appendChild(child);
  }
}

function descendants(root: ContextElement, selector: string): TimelineElement[] {
  return root.children.flatMap((child) => [
    ...(child.matches(selector) ? [child as TimelineElement] : []), ...descendants(child, selector),
  ]);
}
function child(root: ContextElement, selector: string) {
  const node = root.querySelector(selector);
  expect(node).not.toBeNull();
  return node as TimelineElement;
}
const requestId = "request-1";
const event = (name: string, eventSequence: number, fields: Record<string, unknown> = {}) => ({
  type: "event", requestId, name, eventSequence, ...fields,
});
const update = (text = "Progress", sequence = 1) => ({
  id: `update-${sequence}`, role: "assistant", kind: "user_interaction", requestId,
  text, eventSequence: sequence, streaming: false,
});
function setup(loadCommandResults?: (requestId: string, generation: string) => Promise<CommandResult[]>) {
  const documentRoot = { createElement: (tag: string) => new TimelineElement(tag) } as unknown as Document;
  const onOpenFile = vi.fn();
  const renderer = createConversationWorkTimeline({ documentRoot, onOpenFile, canOpenFile: () => true, loadCommandResults });
  const render = (input: ConversationWorkTimelineInput = {}) => renderer.createNode({
    requestId, updates: [update()], streaming: true, ...input,
  }) as unknown as TimelineElement;
  return { renderer, render, onOpenFile };
}

const fileOutput = {
  version: 1, location: "agent_work", rootId: `sha256:${"a".repeat(64)}`,
  relativePath: "report.txt", logicalPath: "report.txt", operation: "created",
};
function tools() {
  return [
    event("tool.started", 1, { tool: "read_file", executionId: "read-1", executorRole: "worker", roleCallId: "worker-1", meta: { path: "source.txt" } }),
    event("tool.completed", 2, { tool: "read_file", executionId: "read-1", executorRole: "worker", roleCallId: "worker-1", ok: true,
      meta: { path: "source.txt", outputPreview: "Exact read evidence", lineCount: 3 } }),
    event("tool.completed", 4, { tool: "write_file", executionId: "write-1", executorRole: "reviewer", roleCallId: "reviewer-1", ok: true,
      meta: { path: "report.txt", inputPreview: "Exact authored body", byteCount: 23, fileOutput } }),
  ];
}

describe("Agent Tables in the work timeline", () => {
  const tableName = "רשימת משימות";
  const notes = { operation: "notes", mutationEvidence: true };
  const read = { operation: "read", tableSearched: true, tableName, tableRowsReturned: 1 };
  const rows = { operation: "rows", tableName, tableChanges: 1, tableRowAction: "update", mutationEvidence: true };
  function table(sequence: number, meta: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
    return event("tool.completed", sequence, {
      tool: "agent_tables", executionId: `tables-${sequence}`, executorRole: "supervisor",
      roleCallId: "root-1", ok: true, meta, ...overrides,
    });
  }
  const titles = (node: ContextElement) => descendants(node, ".conversation-tool-title").map(row => row.textContent);

  test.each(["raw", "projected"])("groups adjacent %s actions and isolates mixed-direction table names", source => {
    const raw = [table(1, notes), table(2, read), table(3, rows)];
    const events = source === "raw" ? raw : raw.map(item => ({
      requestId, eventName: item.name, eventSequence: item.eventSequence, toolActivity: projectToolActivityEvent(item),
    }));
    const node = setup().render({ events, updates: [] });
    const groups = descendants(node, ".conversation-tool-group");
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.tagName).toBe("details");
    expect(group.open).toBe(true);
    expect(child(group, "summary").textContent).toContain("Agent Tables");
    expect(child(group, ".conversation-tool-group-facts").textContent).toBe("1 read · 2 updates");
    expect(titles(group)).toEqual(["Updated Agent Notes", "Searched table", "Updated 1 row"]);
    const targets = descendants(group, ".conversation-tool-target");
    expect(targets.map(target => target.textContent)).toEqual([tableName, tableName]);
    expect(targets.every(target => target.tagName === "bdi" && target.getAttribute("dir") === "auto")).toBe(true);
    expect(descendants(node, ".conversation-tool")).toHaveLength(3);
  });

  test("keeps group and child disclosure choices independent as actions arrive and clears them on forget", () => {
    const f = setup();
    const events = [table(1, notes), table(2, read)];
    const renderGroup = () => child(f.render({ events, updates: [] }), ".conversation-tool-group");
    const group = renderGroup();
    const first = child(group, ".conversation-tool");
    first.open = true;
    first.dispatch("toggle");
    group.open = false;
    group.dispatch("toggle");
    events.push(table(3, rows));
    const refreshed = renderGroup();
    expect(refreshed.open).toBe(false);
    expect(descendants(refreshed, ".conversation-tool").map(tool => tool.open)).toEqual([true, false, false]);
    group.open = true;
    group.dispatch("toggle");
    expect(renderGroup().open).toBe(false);
    f.renderer.forget(requestId);
    const fresh = renderGroup();
    expect(fresh.open).toBe(true);
    expect(child(fresh, ".conversation-tool").open).toBe(false);
  });

  test("keeps intervening tools, messages and distinct calls of the same role in order", () => {
    const events = [
      table(1, notes), table(2, read),
      event("tool.completed", 3, { tool: "read_file", executionId: "file", executorRole: "supervisor", roleCallId: "root-1", ok: true }),
      table(4, rows), table(5, notes),
      table(7, read), table(8, rows),
      table(9, notes, { roleCallId: "root-2" }), table(10, rows, { roleCallId: "root-2" }),
    ];
    const node = setup().render({ events, updates: [update("Between actions", 6)] });
    expect(descendants(node, ".conversation-tool-group").map(titles)).toEqual([
      ["Updated Agent Notes", "Searched table"], ["Updated 1 row", "Updated Agent Notes"],
      ["Searched table", "Updated 1 row"], ["Updated Agent Notes", "Updated 1 row"],
    ]);
    expect(titles(node)[2]).toBe("Read file");
    expect(child(node, ".conversation-work-message").textContent).toContain("Between actions");
  });

  test("distinguishes unchanged and failed actions without showing private input or output", () => {
    const privateFields = { inputPreview: "PRIVATE_INPUT", outputPreview: "PRIVATE_CELLS", query: "PRIVATE_QUERY" };
    const events = [
      table(1, { operation: "rows", tableChanges: 0, stateAlreadySatisfied: true, ...privateFields }),
      table(2, { operation: "read", errorCode: "table_not_found", ...privateFields }, { ok: false }),
    ];
    const node = setup().render({ events, updates: [], streaming: false });
    expect(child(node, ".conversation-tool-group-facts").textContent).toBe("1 unchanged · 1 failed");
    expect(descendants(node, ".conversation-tool-status").map(status => status.textContent)).toEqual(["No change", "Not completed"]);
    expect(node.textContent).not.toContain("PRIVATE_");
  });

  test("a running read becomes one completed search, without attributing its target to older outcomes", () => {
    const f = setup();
    const events = [
      table(1, { operation: "rows" }, { executionId: "" }),
      table(2, { operation: "read" }, { name: "tool.started", ok: undefined }),
    ];
    const live = f.render({ events, updates: [] });
    expect(descendants(live, ".conversation-tool-status").map(status => status.textContent)).toContain("Running");
    expect(live.querySelector(".conversation-tool-target")).toBeNull();
    events.push(table(3, read, { executionId: "tables-2" }));
    const settled = f.render({ events, updates: [], streaming: false });
    const actions = descendants(settled, ".conversation-tool");
    expect(actions).toHaveLength(2);
    expect(actions[0]!.querySelector(".conversation-tool-target")).toBeNull();
    expect(titles(actions[0]!)).not.toContain("Updated 1 row");
    expect(titles(actions[1]!)).toEqual(["Searched table"]);
    expect(child(actions[1]!, ".conversation-tool-target").textContent).toBe(tableName);
  });
});

describe("unified work timeline rendering", () => {
  const commands = [1, 0].map((exitCode, index) => event("tool.completed", index + 1, {
    tool: "exec", generation: "current", executionId: "attempt-" + index, ok: exitCode === 0,
    status: exitCode ? "Exec: failed" : "Exec: complete", message: exitCode ? "Exec failed" : "Exec complete",
    meta: { command: "check", displayTarget: "Sandbox", exitCode, ...(exitCode ? { errorCode: "non_zero_exit" } : {}) },
  }));
  const first: CommandResult = { tool: "exec", executionId: "attempt-0", appliedFiles: 4, exitCode: 1,
    processStatus: "completed", stderr: "<script>AssertionError</script>", stderrTruncated: true };
  const resultLabels = (node: ContextElement) => descendants(node, ".conversation-tool-status").map(row => row.textContent);

  test("shows the files and exit code for each attempt when opening the timeline, including after replay", async () => {
    const read = vi.fn(async (): Promise<CommandResult[]> => [
      { tool: "exec", executionId: "attempt-1", appliedFiles: 1, exitCode: 0, stdout: "checked" }, first,
    ]);
    const f = setup(read);
    const events = commands.map(raw => ({ requestId, eventName: raw.name, toolActivity: projectToolActivityEvent(raw) }));
    const input = { events, hasFinalAnswer: true, streaming: false };
    const node = f.render(input);
    expect(read).not.toHaveBeenCalled();
    expect(resultLabels(node)).toEqual(["Exit code 1", "Exit code 0"]);
    const toggle = child(node, ".conversation-work-toggle");
    toggle.dispatch("click");
    await vi.waitFor(() => expect(resultLabels(node)).toEqual(["4 file changes applied · Exit code 1", "1 file change applied · Exit code 0"]));
    expect(read).toHaveBeenCalledWith(requestId, "current");
    const [one, two] = descendants(node, ".conversation-tool");
    expect(one!.textContent).toContain("Standard error excerpt");
    expect(one!.textContent).toContain(first.stderr);
    expect(one!.querySelector("script")).toBeNull();
    expect(one!.textContent).not.toContain("checked");
    expect(two!.textContent).toContain("Standard output");
    expect(two!.textContent).toContain("checked");
    expect(node.textContent).not.toMatch(/non_zero_exit|not completed|✓|failed/i);
    toggle.dispatch("click");
    toggle.dispatch("click");
    expect(read).toHaveBeenCalledTimes(1);
    expect(descendants(node, ".conversation-tool-preview")).toHaveLength(4);
    for (const command of commands) {
      expect(eventTone(command)).toBe("neutral");
      expect(formatEventLabel(command)).toContain("Exit code");
      expect(formatEventDetail(command)).not.toMatch(/failed|complete/i);
    }
  });

  test.each([{ type: "completed" }, { type: "event", eventName: "request.completed" }])(
    "loads command details on a blocked terminal event without collapsing the timeline (%s)", async terminal => {
      const read = vi.fn(async () => [first]);
      const f = setup(read);
      const events = [...commands, { ...terminal, requestId, generation: "current", disposition: "blocked" }];
      const node = f.render({ events, hasFinalAnswer: false, streaming: false });
      expect(child(node, ".conversation-work-panel").hidden).toBe(false);
      expect(child(node, ".conversation-work-toggle").hidden).toBe(true);
      expect(read).toHaveBeenCalledWith(requestId, "current");
      await vi.waitFor(() => expect(node.textContent).toContain(first.stderr));
      expect(resultLabels(node)).toEqual(["4 file changes applied · Exit code 1", "Exit code 0"]);
    },
  );

  test("never reads terminal results while streaming, awaiting approval or on an unrelated block", () => {
    const read = vi.fn(async () => [first]);
    const f = setup(read);
    const blocked = { type: "completed", requestId, generation: "current", disposition: "blocked" };
    f.render({ events: [...commands, blocked], streaming: true });
    for (const other of [event("tool.approval.required", 3), { ...blocked, requestId: "other" }, { ...blocked, generation: "old" }]) {
      f.render({ events: [...commands, other], streaming: false });
    }
    expect(read).not.toHaveBeenCalled();
  });

  test("retries a rejected receipt fetch on reopen and reuses the successful result", async () => {
    const read = vi.fn(async () => [first]).mockRejectedValueOnce(new Error("offline"));
    const node = setup(read).render({ events: commands, hasFinalAnswer: true, streaming: false });
    const toggle = child(node, ".conversation-work-toggle");
    toggle.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resultLabels(node)).toEqual(["Exit code 1", "Exit code 0"]);
    expect(read).toHaveBeenCalledTimes(1);
    toggle.dispatch("click");
    toggle.dispatch("click");
    expect(read).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(node.textContent).toContain(first.stderr));
    toggle.dispatch("click");
    toggle.dispatch("click");
    expect(read).toHaveBeenCalledTimes(2);
    expect(resultLabels(node)).toEqual(["4 file changes applied · Exit code 1", "Exit code 0"]);
  });

  test.each(["exec_sandbox_start_failed", "exec_cwd_inaccessible"])("keeps %s as a start error without inferring file counts or an exit code", (errorCode) => {
    const node = setup().render({ events: [
      event("tool.completed", 1, { tool: "exec", ok: false, executionId: "x",
        meta: { command: "check", errorCode } }),
      event("tool.completed", 2, { tool: "read_file", ok: true, executionId: "y" }),
    ] });
    expect(resultLabels(node)).toEqual(["Not started", "Completed"]);
    expect(node.textContent).toContain(errorCode);
    expect(node.textContent).not.toMatch(/file changes applied|Exit code|Sent command/);
  });

  test("ignores late or mismatched command data and keeps the recorded exit code when details are unavailable", async () => {
    const late = async () => [first];
    for (const read of [async () => [{ ...first, tool: "exec_wait" as const }], async () => [{ ...first, exitCode: 0 }],
      async () => { throw new Error("unavailable"); }, late]) {
      const f = setup(read);
      const node = f.render({ events: commands, hasFinalAnswer: true, streaming: false });
      child(node, ".conversation-work-toggle").dispatch("click");
      if (read === late) f.renderer.reset();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(resultLabels(node)).toEqual(["Exit code 1", "Exit code 0"]);
      expect(node.textContent).not.toContain(first.stderr);
    }
  });

  test("reports a running process, a real zero count and distinct bounded output streams", async () => {
    const f = setup(async () => [
      { executionId: "begin", tool: "exec", processStatus: "running" },
      { executionId: "wait", tool: "exec_wait", appliedFiles: 0, stdout: "x".repeat(1500), stderr: "warning", exitCode: 0 },
    ]);
    const events = [
      event("tool.completed", 1, { tool: "exec", executionId: "begin", generation: "g" }),
      event("tool.completed", 2, { tool: "exec_wait", executionId: "wait", generation: "g" }),
    ];
    const node = f.render({ events, hasFinalAnswer: true, streaming: false });
    child(node, ".conversation-work-toggle").dispatch("click");
    await vi.waitFor(() => expect(resultLabels(node)).toEqual(["Process running", "0 file changes applied · Exit code 0"]));
    const previews = descendants(node, ".conversation-tool-preview");
    expect(previews.map(x => x.textContent)).toEqual(["x".repeat(1200), "warning"]);
    expect(previews[0]!.getAttribute("aria-label")).toBe("Standard output excerpt");
  });

  test("stays open before a final answer, including waiting, failure and stopped non-streaming states", () => {
    const f = setup();
    for (const name of ["tool.approval.required", "request.failed", "request.cancelled"]) {
      const node = f.render({ streaming: false, events: [event(name, 2)] });
      expect(child(node, ".conversation-work-panel").hidden).toBe(false);
      expect(child(node, ".conversation-work-toggle").hidden).toBe(true);
      expect(node.querySelector(".conversation-role-message")).toBeNull();
    }
    expect(f.renderer.handlesProgressUpdates).toBe(true);
  });

  test("collapses on the first final answer and retains manual reopening across rerenders", () => {
    const f = setup();
    expect(child(f.render(), ".conversation-work-panel").hidden).toBe(false);
    let node = f.render({ hasFinalAnswer: true, streaming: false });
    const oldToggle = child(node, ".conversation-work-toggle");
    expect(oldToggle.hidden).toBe(false);
    expect(oldToggle.getAttribute("aria-expanded")).toBe("false");
    expect(oldToggle.getAttribute("aria-controls")).toBe(child(node, ".conversation-work-panel").id);
    expect(child(node, ".conversation-work-panel").hidden).toBe(true);
    oldToggle.dispatch("click");
    expect(child(node, ".conversation-work-panel").hidden).toBe(false);
    node = f.render({ hasFinalAnswer: true, streaming: false });
    expect(child(node, ".conversation-work-panel").hidden).toBe(false);
    oldToggle.dispatch("click");
    expect(child(f.render({ hasFinalAnswer: true }), ".conversation-work-panel").hidden).toBe(false);
    node = f.render({ hasFinalAnswer: true });
    child(node, ".conversation-work-toggle").dispatch("click");
    expect(child(f.render({ hasFinalAnswer: true }), ".conversation-work-panel").hidden).toBe(true);
  });

  test("isolates expansion by request and resets disclosure state on forget and reset", () => {
    const f = setup();
    const first = f.render({ hasFinalAnswer: true });
    child(first, ".conversation-work-toggle").dispatch("click");
    const second = f.render({ requestId: "request-2", updates: [{ ...update(), requestId: "request-2" }], hasFinalAnswer: true });
    expect(child(second, ".conversation-work-panel").hidden).toBe(true);
    expect(child(f.render({ hasFinalAnswer: true }), ".conversation-work-panel").hidden).toBe(false);
    f.renderer.forget(requestId);
    child(first, ".conversation-work-toggle").dispatch("click");
    expect(child(f.render({ hasFinalAnswer: true }), ".conversation-work-panel").hidden).toBe(true);
    const reopened = f.render({ hasFinalAnswer: true });
    child(reopened, ".conversation-work-toggle").dispatch("click");
    f.renderer.reset();
    expect(child(f.render({ hasFinalAnswer: true }), ".conversation-work-panel").hidden).toBe(true);
  });

  test("keeps all native tool disclosures and file callbacks current after distributing their rows", () => {
    const f = setup();
    const input = { events: tools(), updates: [update("Between tools", 3)] };
    const before = structuredClone(input);
    let node = f.render(input);
    const entries = descendants(node, ".conversation-work-entry");
    expect(entries.map((row) => row.dataset.kind)).toEqual(["tool", "message", "tool"]);
    const labels = descendants(node, ".conversation-work-attribution");
    expect(labels.map(row => row.textContent)).toEqual(["Worker", "Root agent", "Reviewer"]);
    expect(labels.every(row => row.classList.contains("sr-only"))).toBe(true);
    expect(entries.map(row => row.dataset.role)).toEqual(["worker", "root", "reviewer"]);
    const original = descendants(node, ".conversation-tool");
    expect(original).toHaveLength(2);
    for (const disclosure of original) { disclosure.open = true; disclosure.dispatch("toggle"); }
    const oldFile = child(node, ".conversation-tool-file-action");
    expect(node.textContent).toContain("Exact read evidence");
    expect(node.textContent).toContain("Exact authored body");
    expect(descendants(node, ".conversation-tool-status").map((row) => row.textContent)).toEqual(["Completed", "Completed"]);
    node = f.render(input);
    expect(descendants(node, ".conversation-tool").map((row) => row.open)).toEqual([true, true]);
    for (const disclosure of original) { disclosure.open = false; disclosure.dispatch("toggle"); }
    oldFile.dispatch("click", { preventDefault() {}, stopPropagation() {} });
    expect(f.onOpenFile).not.toHaveBeenCalled();
    child(node, ".conversation-tool-file-action").dispatch("click", { preventDefault() {}, stopPropagation() {} });
    expect(f.onOpenFile).toHaveBeenCalledWith({ requestId, executionId: "write-1", output: fileOutput }, expect.anything());
    expect(descendants(f.render(input), ".conversation-tool").map((row) => row.open)).toEqual([true, true]);
    f.renderer.forget(requestId);
    expect(descendants(f.render(input), ".conversation-tool").map((row) => row.open)).toEqual([false, false]);
    expect(input).toEqual(before);
  });

  test("preserves delegation and return detail expansion for every recorded entry", () => {
    const f = setup();
    const bound = { callerRole: "supervisor", callerCallId: "root-1", childRole: "planner", childCallId: "planner-1", objective: "Plan the exact task" };
    const events = [event("role.delegated", 1, bound), event("role.delegated", 2, { ...bound, childCallId: "planner-2", objective: "Plan another task" }),
      event("role.returned", 3, { ...bound, outcome: "completed", summary: "Exact first result" }),
      event("role.returned", 4, { ...bound, childCallId: "planner-2", outcome: "completed", summary: "Exact second result" })];
    let node = f.render({ events, updates: [] });
    const details = descendants(node, ".conversation-role-history-item");
    expect(details).toHaveLength(4);
    for (const detail of details) { detail.open = true; detail.dispatch("toggle"); }
    node = f.render({ events, updates: [] });
    expect(descendants(node, ".conversation-role-history-item").map((row) => row.open)).toEqual([true, true, true, true]);
    expect(node.textContent).toContain("Plan the exact task");
    expect(node.textContent).toContain("Exact second result");
    f.renderer.reset();
    expect(descendants(f.render({ events, updates: [] }), ".conversation-role-history-item").every((row) => !row.open)).toBe(true);
  });

  test("retains memory, basket, skills, sources and safe mixed-direction messages inside the collapsible panel", () => {
    const f = setup();
    const events = [event("memory.retrieval.started", 1), event("memory.retrieval.completed", 2),
      event("runtime.stage", 3, { stage: "information_basket", phase: "discovery_found" }),
      event("runtime.stage", 4, { stage: "supervisor", phase: "skills", summary: "Read exact Skill" }),
      event("tool.completed", 6, { tool: "read_file", executionId: "unknown", executorRole: "made-up-role", ok: true })];
    const model = buildConversationActivityModel({ requestId, events });
    model.sources = [{ version: 1, id: "source-1", callId: "call-1", operation: "search", sources: [{
      url: "https://example.test/report", title: "Exact source", retrieval: "retrieved", presentation: "content", contentTruncated: false,
    }] }];
    const node = f.render({ events, updates: [update("**שלום** <script>untrusted()</script>", 5)], summaryModel: model, hasFinalAnswer: true });
    const panel = child(node, ".conversation-work-panel");
    expect(panel.hidden).toBe(true);
    for (const selector of [".conversation-memory-activity", ".conversation-basket-collection", ".conversation-skill-collection", ".conversation-sources"])
      expect(panel.querySelector(selector)).not.toBeNull();
    const message = child(panel, ".conversation-work-message");
    expect(message.classList.contains("rtl-text")).toBe(true);
    expect(message.textContent).toContain("<strong>שלום</strong>");
    expect(message.textContent).toContain("&lt;script&gt;");
    expect(message.querySelector("button")).toBeNull();
    expect(message.querySelector("time")).toBeNull();
    expect(panel.textContent).toContain("Unattributed actions");
    expect(child(panel, ".conversation-source-link").getAttribute("aria-label")).toContain("https://example.test/report");
    child(node, ".conversation-work-toggle").dispatch("click");
    expect(panel.hidden).toBe(false);
  });

  test("does not alternate root labels for EA interactions and supervisor-owned tools", () => {
    const f = setup();
    const events = [event("tool.completed", 2, { tool: "read_file", executionId: "read-1", executorRole: "supervisor", ok: true })];
    const node = f.render({ events, updates: [update("Starting", 1), update("Finished", 3)] });
    expect(descendants(node, ".conversation-work-attribution").map(row => row.textContent)).toEqual(["Root agent"]);
    expect(node.querySelector(".conversation-work-section")).toBeNull();
    expect(f.renderer.createNode({ requestId, events: [], updates: [] })).toBeNull();
  });

  test("renders memory queue notifications under Memory without an unrecorded executor warning", () => {
    const f = setup();
    const events = [event("tool.completed", 2, { tool: "read_file", executionId: "read-1", executorRole: "supervisor", ok: true }),
      event("memory.save.queued", 3, { stage: "long_term_memory" })];
    const node = f.render({ events, updates: [update("Starting", 1)] });
    const memoryHeading = child(node, ".conversation-work-section");
    expect(memoryHeading.dataset.role).toBe("memory");
    expect(memoryHeading.textContent).toBe("Memory");
    expect(memoryHeading.classList.contains("sr-only")).toBe(false);
    expect(node.textContent).toContain("Memory Save Queued");
    expect(node.textContent).not.toContain("Unattributed actions");
    expect(node.textContent).not.toContain("Executor not recorded");
  });
});

test("Agents timeline omits repeated generic processing rows while keeping skills and tools", () => {
  const f = setup();
  const processing = (sequence: number) => event("Processing the request...", sequence, { stage: "supervisor", phase: "working" });
  const events = [processing(1), event("Read project instructions", 2, { stage: "supervisor", phase: "skills" }), processing(3),
    event("tool.completed", 4, { tool: "read_file", executionId: "read-1", executorRole: "supervisor", ok: true }), processing(5)];
  const before = structuredClone(events);
  const node = f.render({ events, updates: [] });
  expect(node.textContent).not.toContain("Processing The Request");
  expect(node.textContent).toContain("Read Project Instructions");
  expect(descendants(node, ".conversation-work-entry").map((row) => row.dataset.kind)).toEqual(["skill", "tool"]);
  expect(descendants(node, ".conversation-tool")).toHaveLength(1);
  expect(events).toEqual(before);
});
