import { describe, expect, test } from "vitest";
import { createConversationWorkTimeline } from "../../web-ui/app/components/conversation-work-timeline.js";
import { ContextElement } from "./support/composer-context-window-dom.js";
import { createPlanLifecycleHarness } from "./support/web-ui-plan-lifecycle-harness.js";
import { createRealtimeContextHarness } from "./support/realtime-context-harness.js";

const requestId = "request-1";
const counts = { beforeInputTokens: 33146, afterInputTokens: 4954, contextWindowTokens: 32768 };
type Event = Record<string, unknown>;
function event(phase: string, eventSequence: number, extra: Event = {}) {
  return { type: "event", name: "context.compaction." + phase, requestId, eventSequence,
    stage: "context_compaction", phase, invocationId: "a", modelStep: "worker.decision", ...extra };
}

class Element extends ContextElement {
  open = false;
  innerHTML = "";
}
function timeline() {
  const documentRoot = { createElement: (tag: string) => new Element(tag) } as unknown as Document;
  const renderer = createConversationWorkTimeline({ documentRoot });
  function render(state: { events: Event[]; contextWindowByRequest: Map<string, unknown> }, streaming = true) {
    const root = renderer.createNode({ requestId, events: state.events, streaming,
      contextWindow: state.contextWindowByRequest.get(requestId), hasFinalAnswer: !streaming }) as unknown as Element;
    const list = root.querySelector(".conversation-work-entries")!;
    const rows = list.children.filter(row => row.dataset.kind);
    const dividers = rows.flatMap(row => {
      const divider = row.querySelector(".conversation-compaction");
      return divider ? [divider as Element] : [];
    });
    return { root, rows, dividers, headings: dividers.map(node => node.querySelector("summary")!.textContent) };
  }
  return { renderer, render };
}

describe("context compaction in the work timeline", () => {
  test("updates a single disclosure in place between actions without replaying the diagnostic prose", () => {
    const { controller, state } = createRealtimeContextHarness();
    const { render, renderer } = timeline();
    const notice = (eventSequence: number) => ({ type: "event", requestId, name: "note", stage: "worker", eventSequence });
    controller.handle(notice(1));
    controller.handle(event("started", 2, { reason: "context_window_threshold" }));
    const first = render(state);
    expect(first.headings).toEqual(["Compacting context…"]);
    expect(first.root.querySelector(".conversation-work-section")).toBeNull();
    expect(first.dividers[0]!.open).toBe(false);
    first.dividers[0]!.open = true;
    controller.handle(event("progress", 3, { step: "processing", progressAt: 1234, status: "Processing" }));
    controller.handle(notice(4));
    const terminal = event("completed", 5, { ...counts, reason: "context_window_threshold", message: "Compaction recorded" });
    controller.handle(terminal);
    controller.handle({ ...terminal, seqNo: 77 });
    const before = structuredClone(state.events);
    const result = render(state);
    expect(result.rows.map(row => row.dataset.kind)).toEqual(["event", "compaction", "event"]);
    expect(result.rows[1]!.dataset.entryId).toBe(first.rows[1]!.dataset.entryId);
    expect(result.headings).toEqual(["Context compacted · 101.2% → 15.1%"]);
    expect(result.dividers[0]!.open).toBe(true);
    const details = result.dividers[0]!.querySelector(".conversation-compaction-details")!;
    expect(details.textContent).toContain("33,146 → 4,954 input tokens");
    expect(details.textContent).toContain("context window threshold");
    expect(details.textContent).toContain("Compaction recorded");
    expect(state.events).toEqual(before);
    renderer.forget(requestId);
    expect(render(state).dividers[0]!.open).toBe(false);
  });

  test("restores separate readings for overlapping cycles, even when a later one finishes first", async () => {
    const events = [event("started", 1), event("started", 2, { invocationId: "b" }),
      event("completed", 3, { invocationId: "b", beforeUsedContextPercent: 83, afterUsedContextPercent: 21 }),
      event("completed", 4, counts)].map(e => ({ ...e, seqNo: e.eventSequence, generation: "one" }));
    const h = createPlanLifecycleHarness({ sessionId: "session-1",
      messages: [{ id: "answer", role: "assistant", requestId, content: "Saved" }],
      requests: [{ requestId, status: "completed", events: events.reverse(),
        lifecycle: { schemaVersion: 1, requestId, generation: "one", revision: 1, status: "completed" } }] });
    await h.conversationSession.openSession("session-1");
    const restored = timeline().render(h.state, false);
    expect(restored.headings).toEqual(["Context compacted · 101.2% → 15.1%", "Context compacted · 83% → 21%"]);
    expect(restored.root.querySelector(".conversation-work-panel")?.hidden).toBe(true);
    restored.root.querySelector(".conversation-work-toggle")!.dispatch("click");
    expect(restored.root.querySelector(".conversation-work-panel")?.hidden).toBe(false);
  });

  test.each([
    ["failed", { reason: "context_compaction_timeout" }, "failed", "Compaction timed out"],
    ["failed", { reason: "projection_grew" }, "discarded", "Original context kept"],
    ["completed", { outcome: "discarded" }, "discarded", "Original context kept"],
    ["completed", { afterInputTokens: null }, "completed", "Context compacted"],
  ] as const)("shows %s with %j without a misleading reduction", (phase, fields, status, label) => {
    const { controller, state } = createRealtimeContextHarness();
    controller.handle(event("started", 1));
    controller.handle(event(phase, 2, { ...counts, ...fields }));
    const result = timeline().render(state);
    expect(result.headings).toEqual([label]);
    expect(result.dividers[0]!.dataset.status).toBe(status);
    expect(result.dividers[0]!.textContent).not.toContain("→");
  });

  test("does not keep spinning after cancellation or show a successful reduction on conflicting receipts", () => {
    const { controller, state } = createRealtimeContextHarness();
    controller.handle(event("started", 1));
    controller.handle(event("completed", 2, { ...counts, invocationId: "b" }));
    controller.handle(event("failed", 3, { invocationId: "b" }));
    controller.handle({ type: "failed", requestId, eventSequence: 4, error: "request_cancelled" });
    const result = timeline().render(state, false);
    expect(result.headings).toEqual(["Compaction interrupted", "Compaction outcome unclear"]);
  });

  test("does not merge unsequenced cycles or guess a pairing for legacy events with no invocation", () => {
    const { controller, state } = createRealtimeContextHarness();
    for (const invocationId of ["a", "b", undefined])
      controller.handle(event("started", 0, { invocationId, eventSequence: undefined }));
    controller.handle(event("completed", 1, { invocationId: undefined }));
    controller.handle(event("completed", 2, { invocationId: "b", ...counts }));
    expect(timeline().render(state).headings).toEqual([
      "Compacting context…", "Context compacted · 101.2% → 15.1%", "Compaction started", "Context compacted",
    ]);
  });

  test("never attaches a current cycle's reading to a different generation or request", () => {
    const { controller, state } = createRealtimeContextHarness();
    const scope = { sessionId: "session-1", environment: "environment-1", generation: "current" };
    controller.handle(event("started", 1, scope));
    controller.handle(event("completed", 2, { ...scope, ...counts }));
    controller.handle(event("started", 3, { ...scope, generation: "foreign" }));
    controller.handle(event("started", 4, { ...scope, requestId: "other" }));
    expect(timeline().render(state).headings).toEqual(["Context compacted · 101.2% → 15.1%", "Compaction started"]);
  });
});
