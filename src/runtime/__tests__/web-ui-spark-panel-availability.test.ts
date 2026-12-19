import { beforeEach, expect, test, vi } from "vitest";
// @ts-expect-error Browser component.
import { createSparkChatPanel } from "../../web-ui/app/components/spark-chat/panel.js";

const placement = vi.hoisted(() => ({ hiddenAtRestore: false }));
vi.mock("../../web-ui/app/components/spark-chat/placement.js", () => ({
  createSparkChatPlacement: ({ root, launcher }: any) => {
    placement.hiddenAtRestore = launcher.hidden;
    root.ownerDocument.body.append(launcher);
    return { refresh: vi.fn(), reset: vi.fn() };
  },
}));

class ElementStub extends EventTarget {
  hidden = false; textContent = ""; innerHTML = ""; className = "";
  dataset: Record<string, string> = {};
  parentNode: ElementStub | null = null;
  attributes = new Map<string, string>();
  constructor(readonly ownerDocument: any) { super(); }
  append(node: ElementStub) { node.parentNode = this; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  insertAdjacentHTML = vi.fn();
  focus = vi.fn();
  querySelectorAll = (_selector: string): ElementStub[] => [];
  querySelector = (_selector: string): ElementStub | null => null;
}

function fixture() {
  const documentRoot: any = { activeElement: null };
  documentRoot.body = new ElementStub(documentRoot);
  const rail = new ElementStub(documentRoot);
  documentRoot.body.querySelector = (selector: string) => selector === "[data-spark-orbit-rail]" ? rail : null;
  const panel = new ElementStub(documentRoot), notice = new ElementStub(documentRoot);
  panel.hidden = true; notice.hidden = true;
  const names = ["launcherButton", "messagesList", "composerInput", "closeButton", "mascotButton", "noticeButton", "dismissNoticeButton", "sendNextMenu", "unreadBadge"];
  const nodes = Object.fromEntries(names.map((name) => {
    const node = new ElementStub(documentRoot); node.dataset.spark = name;
    return [name, node];
  }));
  documentRoot.createElement = (tag: string) => {
    const node = new ElementStub(documentRoot);
    if (tag !== "aside") return node;
    node.querySelectorAll = () => Object.values(nodes);
    node.querySelector = (selector) => selector === ".spark-chat-panel" ? panel : notice;
    return node;
  };
  const component = createSparkChatPanel({ documentRoot });
  return { component, nodes, documentRoot, rail };
}

beforeEach(() => { placement.hiddenAtRestore = false; });

test("a restored floating launcher stays hidden before availability is resolved", () => {
  const f = fixture();
  expect(f.nodes.launcherButton!.parentNode).toBe(f.documentRoot.body);
  expect(placement.hiddenAtRestore).toBe(true);
  expect(f.nodes.launcherButton!.hidden).toBe(true);
  expect(f.component.root.hidden).toBe(true);
  f.component.setAvailable(true);
  expect(f.nodes.launcherButton!.hidden).toBe(false);
  f.nodes.launcherButton!.dispatchEvent(new Event("click"));
  expect(f.component.isOpen()).toBe(true);
  f.component.setAvailable(false);
  expect(f.nodes.launcherButton!.hidden).toBe(true);
  expect(f.component.root.hidden).toBe(true);
  expect(f.component.isOpen()).toBe(false);
});

test("the launcher, panel and rail share Orbit while the existing unread count owns its label", () => {
  const { component, nodes, rail } = fixture();
  expect(rail.innerHTML).toContain('class="spark-orbit"');
  expect(component.root.innerHTML.split(rail.innerHTML)).toHaveLength(3);
  component.setAvailable(true);
  component.setUnread(3);
  expect(nodes.unreadBadge!.hidden).toBe(false);
  expect(nodes.unreadBadge!.textContent).toBe("3");
  expect(nodes.launcherButton!.attributes.get("aria-label")).toBe("Open SPARK chat, 3 unread messages");
  nodes.launcherButton!.dispatchEvent(new Event("click"));
  expect(nodes.unreadBadge!.hidden).toBe(false);
  component.setUnread(0);
  expect(nodes.unreadBadge!.hidden).toBe(true);
  expect(nodes.launcherButton!.attributes.get("aria-label")).toBe("Open SPARK chat");
  nodes.mascotButton!.dispatchEvent(new Event("click"));
  expect(component.isOpen()).toBe(false);
});
