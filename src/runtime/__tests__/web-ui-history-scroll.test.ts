import { expect, test, vi } from "vitest";
// @ts-expect-error Browser view.
import { createConversationView } from "../../web-ui/app/components/conversation-view.js";
// @ts-expect-error Browser controller.
import { createHistoryPagination } from "../../web-ui/app/controllers/history-pagination.js";
import { ContextElement } from "./support/composer-context-window-dom.js";

class ViewElement extends ContextElement {
  private top = 0;
  get scrollTop() { return this.top; }
  set scrollTop(value: number) {
    const next = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
    if (next === this.top) return;
    this.top = next;
    // Browsers dispatch scroll after programmatic positioning too.
    queueMicrotask(() => this.dispatch("scroll"));
  }
  scrollHeight = 1000;
  clientHeight = 200;
  set innerHTML(value: string) { this.textContent = value; }
  get innerHTML() { return this.textContent; }
}

test("rendering a target window keeps it bounded; only Jump to latest fetches the end", async () => {
  const documentRoot = { createElement: (tag: string) => new ViewElement(tag) };
  const dom = { messagesList: documentRoot.createElement("div"), jumpToLatestButton: documentRoot.createElement("button") };
  const viewport = { requestAnimationFrame: vi.fn() };
  const view = createConversationView({
    dom, documentRoot, viewport,
    getMessages: () => [{ id: "old", role: "assistant", text: "", createdAt: 1 }],
    getActivityForMessage: () => ({ events: [] }), showContextWindow: false,
    createActivityView: () => ({ createNode: () => null, reset() {} }),
    notify: vi.fn(),
  });
  let hasNewer = true;
  const latest = vi.fn(async () => { hasNewer = false; });
  view.setHistoryPager({ hasNewer: () => hasNewer, renderControls() {}, latest });
  view.bind(); view.render();
  expect(latest).not.toHaveBeenCalled();
  expect(dom.jumpToLatestButton.hidden).toBe(false);
  dom.jumpToLatestButton.dispatch("click");
  await Promise.resolve();
  expect(latest).toHaveBeenCalledOnce();
});

test.each(["wheel", "touchmove", "pointerdown", "keydown"])("target positioning never fetches pages; %s scrolling fetches one", async (input) => {
  const documentRoot = { createElement: (tag: string) => new ViewElement(tag) };
  const dom = { messagesList: documentRoot.createElement("div"), jumpToLatestButton: documentRoot.createElement("button") };
  const viewport = { requestAnimationFrame: vi.fn() };
  const state = { currentSessionId: "session", sessionViewVersion: 1, messages: [{ id: "old", role: "assistant", text: "", createdAt: 1 }] };
  const view = createConversationView({
    dom, documentRoot, viewport, getMessages: () => state.messages,
    getActivityForMessage: () => ({ events: [] }), showContextWindow: false,
    createActivityView: () => ({ createNode: () => null, reset() {} }), notify: vi.fn(),
  });
  const client = { loadSession: vi.fn(async () => ({ messages: [{ id: "newer", role: "assistant", text: "", createdAt: 2 }], requests: [], newerCursor: "next-newer" })) };
  const history = createHistoryPagination({
    state, dom, client, selectedEnvironmentId: () => "dev", normalizeMessage: (message: unknown) => message,
    onRequests: vi.fn(), renderMessages: view.render, applyReadState: vi.fn(),
    conversationView: { setHistoryPager: view.setHistoryPager, preserveScroll: (change: () => void) => change() },
  });
  history.adopt({ nextCursor: "older", newerCursor: "newer" });
  view.bind(); view.render();
  expect(dom.messagesList.scrollTop).toBe(0);
  expect(viewport.requestAnimationFrame).not.toHaveBeenCalled();
  // Simulate a caller's target positioning, including a position near a page boundary.
  dom.messagesList.scrollTop = 800;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(client.loadSession).not.toHaveBeenCalled();
  dom.messagesList.dispatch(input, { key: "ArrowDown" });
  dom.messagesList.scrollTop = 790;
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(client.loadSession).toHaveBeenCalledExactlyOnceWith("session", "dev", { cursor: "newer" });
  expect(state.messages.map((message) => message.id)).toEqual(["old", "newer"]);
  // A later layout or render scroll must not cause another fetch without input.
  dom.messagesList.scrollTop = 800;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(client.loadSession).toHaveBeenCalledOnce();
});

function planViewport(scrollBehavior?: object) {
  const documentRoot = { createElement: (tag: string) => new ViewElement(tag) };
  const messagesList = documentRoot.createElement("section");
  const jumpToLatestButton = documentRoot.createElement("button");
  const composerPlan = documentRoot.createElement("div");
  const frames: Array<() => void> = [];
  const observe = vi.fn();
  let resize: () => void;
  const viewport = {
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe = observe;
    },
  };
  let planVisible = true;
  const requestId = "current";
  const view = createConversationView({
    dom: { messagesList, jumpToLatestButton, composerPlan }, documentRoot, viewport, scrollBehavior,
    getMessages: () => [{ id: "reply", role: "assistant", requestId, text: "Working", createdAt: 1 }],
    getActivityForMessage: () => ({
      events: [], taskProgress: planVisible ? { requestId, summary: "Build the catalog" } : null,
    }),
    showContextWindow: false,
    createActivityView: () => ({ createNode: () => null, reset() {} }),
    notify: vi.fn(),
  });
  view.bind();
  return {
    view, list: messagesList, jump: jumpToLatestButton, plan: composerPlan, observe,
    resize(height: number) { messagesList.clientHeight = height; resize(); },
    settle() { while (frames.length) frames.shift()!(); },
    hidePlan() { planVisible = false; view.render(); },
  };
}

test("plan disclosure follows the final line through resize frames and delayed scroll events", async () => {
  const { view, list, resize, settle, observe } = planViewport();
  view.bind();
  expect(observe).toHaveBeenCalledExactlyOnceWith(list);
  view.render();
  settle();
  expect(list.scrollTop).toBe(800);
  resize(160);
  expect(list.scrollTop).toBe(840);
  // The readback from our pin can arrive after the next layout has started.
  list.clientHeight = 100;
  await Promise.resolve();
  resize(100);
  expect(list.scrollTop).toBe(900);
  resize(200);
  expect(list.scrollTop).toBe(800);
  expect(list.classList.contains("has-content-above")).toBe(true);
  expect(list.classList.contains("has-content-below")).toBe(false);
  list.scrollHeight = 200;
  resize(200);
  expect(list.scrollTop).toBe(0);
  expect(list.classList.contains("has-content-above")).toBe(false);
  expect(list.classList.contains("has-content-below")).toBe(false);
});

test("reading a few pixels back survives pending frames, plan resizing and streamed messages", async () => {
  const { view, list, jump, settle, resize } = planViewport();
  view.render();
  list.scrollTop = 788;
  settle();
  expect(list.scrollTop).toBe(788);
  await Promise.resolve();
  expect(jump.hidden).toBe(false);
  expect(list.classList.contains("has-content-below")).toBe(true);
  resize(90);
  list.scrollHeight += 150;
  view.render();
  settle();
  expect(list.scrollTop).toBe(788);
  expect(list.classList.contains("has-content-above")).toBe(true);
  jump.dispatch("click");
  expect(list.scrollTop).toBe(1060);
  expect(list.classList.contains("has-content-below")).toBe(false);
  expect(jump.hidden).toBe(true);
  list.scrollTop = 0;
  await Promise.resolve();
  expect(list.classList.contains("has-content-above")).toBe(false);
  expect(list.classList.contains("has-content-below")).toBe(true);
  view.reset();
  expect(list.classList.contains("has-content-below")).toBe(false);
});

test("the current reading position is captured before the plan disappears", async () => {
  const { view, list, hidePlan, settle } = planViewport();
  view.render();
  list.scrollTop = 784;
  await Promise.resolve();
  hidePlan();
  settle();
  expect(list.scrollTop).toBe(784);
  expect(list.classList.contains("has-content-above")).toBe(false);
  expect(list.classList.contains("has-content-below")).toBe(false);
});

test("a hidden plan clears both fades before the next message render", async () => {
  const { view, list, plan, resize, settle } = planViewport();
  view.render();
  list.scrollTop = 240;
  await Promise.resolve();
  expect(list.classList.contains("has-content-above")).toBe(true);
  expect(list.classList.contains("has-content-below")).toBe(true);
  plan.hidden = true;
  resize(280);
  settle();
  expect(list.classList.contains("has-content-above")).toBe(false);
  expect(list.classList.contains("has-content-below")).toBe(false);
  expect(list.scrollTop).toBe(240);
});

test("resizing a plan never jumps out of a paged history window", () => {
  const { view, list, jump, resize, settle } = planViewport();
  const latest = vi.fn();
  view.setHistoryPager({ hasNewer: () => true, renderControls() {}, latest });
  list.scrollTop = 800;
  view.render();
  resize(70);
  settle();
  expect(list.scrollTop).toBe(800);
  expect(jump.hidden).toBe(false);
  expect(latest).not.toHaveBeenCalled();
});

test("a custom reader owns plan resizing without a second scroll listener", () => {
  const reader = { onLayoutChange: vi.fn(), afterRender: vi.fn(), toEnd: vi.fn() };
  const { view, list, jump, resize } = planViewport(reader);
  view.render();
  expect(reader.afterRender).toHaveBeenCalledOnce();
  resize(0);
  expect(reader.onLayoutChange).not.toHaveBeenCalled();
  resize(145);
  expect(reader.onLayoutChange).toHaveBeenCalledOnce();
  expect(list.listeners.has("scroll")).toBe(false);
  expect(list.scrollTop).toBe(0);
  expect(list.classList.contains("has-content-below")).toBe(false);
  jump.dispatch("click");
  expect(reader.toEnd).toHaveBeenCalledOnce();
});
