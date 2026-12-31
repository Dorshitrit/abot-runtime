import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createLongTermMemoryManager } from "../../web-ui/app/components/long-term-memory/manager.js";
import { createLongTermMemoryController } from "../../web-ui/app/controllers/long-term-memory/controller.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createAppEventBindings } from "../../web-ui/app/controllers/app-event-bindings.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createWorkspaceShell } from "../../web-ui/app/components/workspace-shell.js";
import { FakeElement } from "./support/fake-element.js";
import { createWorkspaceShellHarness } from "./support/workspace-shell-harness.js";

async function pressEscape(target: FakeElement, documentEvents: EventTarget, consumed = false) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
  if (consumed) event.preventDefault();
  const path: FakeElement[] = [];
  // Cancelling an edit removes the textarea. An in-flight DOM event keeps its original path.
  for (let node: FakeElement | null = target; node; node = node.parentElement) path.push(node);
  for (const node of path) {
    if (event.cancelBubble) break;
    for (const listener of node.listeners.get("keydown") ?? []) listener(event);
  }
  if (!event.cancelBubble) documentEvents.dispatchEvent(event);
  await setImmediate();
}

test("one Escape cancels an unsaved Memory edit and the next Escape returns to Chat", async () => {
  const harness = createWorkspaceShellHarness();
  const shell = createWorkspaceShell(harness);
  await shell.activateWorkspace("memory", { focus: false });
  const documentEvents = new EventTarget();
  const controls: Record<string, EventTarget> = {};
  const dom = new Proxy(controls, { get: (_, id: string) => controls[id] ??= new EventTarget() });
  createAppEventBindings({ dom, documentRoot: documentEvents, state: {}, shell,
    actions: {}, modelSelector: {}, composerActions: { closeMenu: () => false } }).bind();

  const doc = {} as ConstructorParameters<typeof FakeElement>[1];
  doc.createElement = (tag) => new FakeElement(tag, doc);
  const root = doc.createElement("section");
  const record = { id: "memory-1", content: "Keep this memory", tags: [], createdAt: "2026-10-01", updatedAt: "2026-10-01", origin: "web_ui" } as const;
  const client = {
    listLongTermMemories: async () => ({ items: [record], total: 1, status: { enabled: true, available: true } }),
    searchLongTermMemories: vi.fn(), createLongTermMemory: vi.fn(), updateLongTermMemory: vi.fn(),
    deleteLongTermMemory: vi.fn(),
  };
  let view: ReturnType<typeof createLongTermMemoryManager>;
  const controller = createLongTermMemoryController({ client, getEnvironmentId: () => "dev", render: snapshot => view?.render(snapshot) });
  view = createLongTermMemoryManager({ actions: controller });
  view.mount(root);
  await controller.load();
  root.querySelector('[data-memory-management-action="edit"]')!.dispatch("click");
  expect(root.querySelector("[data-memory-dialog]")?.open).toBe(true);
  const input = root.querySelector("[data-memory-editor-content]")!;
  input.value = "Discard this change";
  input.focus();

  await pressEscape(input, documentEvents, true);
  expect(root.querySelector("[data-memory-editor-content]")).toBe(input);
  expect(shell.activeWorkspace()).toBe("memory");

  await pressEscape(input, documentEvents);
  expect(root.querySelector("[data-memory-editor-content]")).toBeNull();
  expect(root.querySelector("[data-memory-dialog]")).toBeNull();
  expect(root.textContent).toContain(record.content);
  expect(client.updateLongTermMemory).not.toHaveBeenCalled();
  expect(shell.activeWorkspace()).toBe("memory");
  expect(harness.dom.memoryWorkspacePanel.hidden).toBe(false);

  await pressEscape(root, documentEvents);
  expect(shell.activeWorkspace()).toBe("chat");
  expect(harness.dom.chatPanel.hidden).toBe(false);
});
