import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only component has no declaration surface.
import { appendMemoryReceipt, createSessionMemoriesDialog } from "../../web-ui/app/components/session-memories.js";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";

const message = { role: "assistant", requestId: "this-turn", text: "OK" };
const saved = { id: "one", requestId: message.requestId, text: "הביטוח מתחדש ביולי", action: "created" };
const updated = { ...saved, id: "two", text: "<img src=x> & June", action: "updated" };
const receipt = { requestId: message.requestId, status: "saved", items: [saved, updated] };

function setup() {
  const documentRoot = {} as FakeDocument;
  documentRoot.createElement = (tag) => new FakeElement(tag, documentRoot);
  documentRoot.body = documentRoot.createElement("body");
  return { documentRoot, host: documentRoot.body, onOpen: vi.fn(), onClose: vi.fn() };
}

function card(overrides = {}) {
  const view = setup();
  appendMemoryReceipt({ ...view, container: view.host, message, receipt, ...overrides });
  return view;
}

test("shows each current record once under the matching final reply and opens its exact ID", () => {
  const items = [
    { ...saved, text: "superseded" },
    { ...updated, id: "other", requestId: "other-turn", text: "unrelated" },
    saved, updated,
  ];
  const { host, onOpen } = card({ receipt: { ...receipt, items } });
  expect(host.querySelectorAll(".memory-receipt")).toHaveLength(1);
  const titles = host.querySelectorAll(".session-memory-title");
  expect(titles.map((node) => node.textContent)).toEqual(["Memory saved", "Memory updated"]);
  const rows = host.querySelectorAll(".session-memory-text");
  expect(rows.map((node) => node.textContent)).toEqual([saved.text, updated.text]);
  expect(rows[0]?.getAttribute("dir")).toBe("auto");
  expect(host.querySelector("img")).toBeNull();
  host.querySelectorAll("button")[1]!.dispatch("click");
  expect(onOpen).toHaveBeenCalledWith(updated.id);
});

test.each([
  { receipt: undefined },
  { receipt: { ...receipt, requestId: "another" } },
  { receipt: { ...receipt, items: [] } },
  { message: { ...message, role: "user" } },
  { message: { ...message, streaming: true } },
  { message: { ...message, kind: "tool_approval_request" } },
  { message: { ...message, kind: "user_interaction" } },
  { events: [{ requestId: message.requestId, type: "failed" }] },
  { events: [{ requestId: message.requestId, type: "completed", disposition: "blocked" }] },
])("never infers a save from a message or an incomplete turn (%#)", (overrides) => {
  expect(card(overrides).host.children).toHaveLength(0);
});

test("a deletion receipt has no content or link and only appears under its completed reply", () => {
  const deletion = { requestId: message.requestId, status: "deleted", deleted: true, items: [] };
  const { host } = card({ receipt: deletion });
  expect(host.textContent).toBe("Memory deleted");
  expect(host.querySelector("button")).toBeNull();
  expect(card({ receipt: deletion, message: { ...message, streaming: true } }).host.children).toHaveLength(0);
  expect(card({ receipt: deletion, message: { ...message, requestId: "other" } }).host.children).toHaveLength(0);
});

test("a mixed receipt only links the updated record and keeps the failure notice generic", () => {
  const partial = { ...receipt, status: "partial", deleted: true, items: [updated] };
  const { host } = card({ receipt: partial });
  expect(host.querySelectorAll(".session-memory-title").map(node => node.textContent))
    .toEqual(["Memory updated", "Memory deleted"]);
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(host.querySelector("button")?.dataset.memoryId).toBe(updated.id);
  expect(host.querySelector(".session-memory-notice")?.textContent).toBe("Some memory changes could not be applied.");
});

test("partial receipts retain saved records and a rejected change never offers a link", () => {
  const partial = card({ receipt: { ...receipt, status: "partial", items: [saved] } });
  expect(partial.host.textContent).toContain(saved.text);
  expect(partial.host.querySelector(".session-memory-notice")?.textContent).toBe("Some memory changes could not be applied.");
  const failed = card({ receipt: { ...receipt, status: "failed", items: [] } });
  expect(failed.host.textContent).toBe("Could not apply the memory change.");
  expect(failed.host.querySelector("button")).toBeNull();
});

test("Session memories clears stale entries while switching, loading, failing and closing", () => {
  const view = setup();
  const { render } = createSessionMemoriesDialog(view);
  const modal = view.host.querySelector("dialog")!;
  const close = modal.querySelector(".confirmation-close")!;
  const status = modal.querySelector('[role="status"]')!;
  render({ open: true, items: [saved, updated] });
  expect(modal.open).toBe(true);
  expect(view.documentRoot.activeElement).toBe(close);
  const entry = modal.querySelector(".session-memory-entry")!;
  entry.dispatch("click");
  expect(view.onOpen).toHaveBeenCalledWith(saved.id);
  entry.focus();
  render({ open: true, items: [{ ...saved, text: "Current" }] });
  expect(modal.textContent).not.toContain(saved.text);
  expect(modal.textContent).not.toContain(updated.text);
  expect(view.documentRoot.activeElement?.dataset.memoryId).toBe(saved.id);
  render({ open: true, loading: true, items: [saved] });
  expect(status.textContent).toContain("Loading");
  expect(modal.querySelector(".session-memory-entry")).toBeNull();
  expect(view.documentRoot.activeElement).toBe(close);
  render({ open: true, error: "private diagnostic", items: [saved] });
  expect(status.textContent).toContain("unavailable");
  expect(modal.textContent).not.toContain("private diagnostic");
  expect(modal.textContent).not.toContain(saved.text);
  render({ open: true, items: [] });
  expect(status.textContent).toContain("No saved memories");
  render({ open: true, items: [saved] });
  render({ open: false });
  expect(modal.open).toBe(false);
  expect(modal.textContent).not.toContain(saved.text);
});

test("Session memories handles native cancellation and consumes Escape before workspace shortcuts", () => {
  const view = setup();
  const { render } = createSessionMemoriesDialog(view);
  render({ open: true, items: [saved] });
  const modal = view.host.querySelector("dialog")!;
  const event = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() };
  for (const handler of modal.listeners.get("keydown")!) handler(event);
  expect(view.onClose).toHaveBeenCalledOnce();
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(event.stopPropagation).toHaveBeenCalledOnce();
  expect(modal.dispatch("cancel").preventDefault).toHaveBeenCalledOnce();
  modal.querySelector(".confirmation-close")!.dispatch("click");
  expect(view.onClose).toHaveBeenCalledTimes(3);
});
