import type { ContextWindowState } from "../../web-ui/app/lib/context-window-state.js";
import { afterEach, expect, test, vi } from "vitest";
import { createRealtimeContextHarness } from "./support/realtime-context-harness.js";
import { buildConversationStatus } from "../../web-ui/app/lib/conversation-status-model.js";
// @ts-expect-error Browser component.
import { createConversationStatus } from "../../web-ui/app/components/conversation-status.js";
import { createComposerContextDom } from "./support/composer-context-window-dom.js";

afterEach(() => vi.useRealTimers());
const base = { type: "event", requestId: "request-1", invocationId: "outer-1", modelStep: "execution.decision" };
const start = { ...base, name: "context.compaction.started", eventSequence: 1 };
const progress = { ...base, name: "context.compaction.progress", eventSequence: 2, step: "processing",
  status: "Compacting context · 2/5 sources processed", completedUnits: 2, totalUnits: 5, progressAt: 1000 };

test.each([
  { name: "context.compaction.completed", outcome: "discarded", reason: "projection_grew" },
  { name: "context.compaction.failed", reason: "projection_grew" },
])("a discarded projection closes the cycle and preserves the last real reduction ($name)", (terminal) => {
  const { controller, state, assistant } = createRealtimeContextHarness();
  controller.handle({ ...start, invocationId: "committed" });
  controller.handle({ ...base, invocationId: "committed", name: "context.compaction.completed",
    eventSequence: 2, beforeInputTokens: 90, afterInputTokens: 60, contextWindowTokens: 100 });
  controller.handle({ ...start, eventSequence: 3 });
  controller.handle({ ...base, ...terminal, eventSequence: 4 });
  const current = state.contextWindowByRequest.get("request-1") as ContextWindowState;
  expect(current.pendingCompaction).toBeNull();
  expect(current.cycles.get("outer-1")?.status).toBe("discarded");
  expect(current.lastCompaction).toMatchObject({ invocationId: "committed", beforePercent: 90, afterPercent: 60 });
  expect(state.events.at(-1)).toMatchObject({ name: "Continuing with original context", tone: "neutral" });
  expect(assistant.streaming).toBe(true);
});

test("live/replayed progress updates one cycle without replacing lifecycle or reopening terminal work", () => {
  const { controller, state } = createRealtimeContextHarness();
  controller.handle(start);
  controller.handle(progress);
  const current = () => state.contextWindowByRequest.get("request-1") as ContextWindowState;
  expect(current().pendingCompaction!.progress).toMatchObject({ completedUnits: 2, totalUnits: 5 });
  expect(buildConversationStatus({ requestId: "request-1", streaming: true, contextWindow: current() })).toMatchObject({ label: "Summarizing context…" });
  controller.handle({ ...progress, eventSequence: 1, seqNo: 99, completedUnits: 0 });
  controller.handle({ ...progress, seqNo: 100 });
  controller.handle({ ...progress, eventSequence: 3, requestId: "another" });
  expect(current().pendingCompaction!.progress).toMatchObject({ completedUnits: 2, eventSequence: 2 });
  controller.handle({ ...base, name: "context.compaction.completed", eventSequence: 4 });
  controller.handle({ ...progress, eventSequence: 5 });
  expect(current().pendingCompaction).toBeNull();
  expect(current().cycles.get("outer-1")!.status).toBe("completed");
});

test("parallel cycles stay separate and request cancellation fences later progress", () => {
  const { controller, state } = createRealtimeContextHarness();
  controller.handle(start);
  controller.handle({ ...start, invocationId: "outer-2", eventSequence: 2 });
  controller.handle({ ...progress, eventSequence: 3 });
  controller.handle({ ...progress, invocationId: "outer-2", eventSequence: 4, completedUnits: 1 });
  const current = () => state.contextWindowByRequest.get("request-1") as ContextWindowState;
  expect(current().cycles.get("outer-1")!.progress!.completedUnits).toBe(2);
  expect(current().cycles.get("outer-2")!.progress!.completedUnits).toBe(1);
  controller.handle({ type: "failed", requestId: "request-1", eventSequence: 5, error: "request_cancelled" });
  controller.handle({ ...progress, eventSequence: 6 });
  expect(current().pendingCompaction).toBeNull();
});

test("one compaction indicator stays active across FIFO source resets until the outer cycle completes", () => {
  vi.useFakeTimers();
  const { controller, state } = createRealtimeContextHarness();
  controller.handle(start);
  const dom = createComposerContextDom();
  const message = { id: "a", requestId: "request-1", role: "assistant", streaming: true };
  const status = createConversationStatus({ getActiveRequestId: () => "request-1",
    getActivityForMessage: () => ({ contextWindow: state.contextWindowByRequest.get(message.requestId) }),
    documentRoot: dom.documentRoot });
  const node = status.createNode(message); dom.container.appendChild(node);
  expect(node.textContent).toBe("Summarizing context…");
  for (const [index, completedUnits] of [0, 1, 0, 1].entries()) {
    controller.handle({ ...progress, eventSequence: 2 + index, completedUnits, totalUnits: 1,
      status: `Compacting context · ${completedUnits}/1 sources processed` });
    status.render();
    vi.advanceTimersByTime(3000);
    expect(node.textContent).toBe("Summarizing context…");
    expect(dom.container.children).toEqual([node]);
  }
  controller.handle({ ...base, name: "context.compaction.completed", eventSequence: 6 });
  status.render();
  expect(node.textContent).toBe("Working…");
});
