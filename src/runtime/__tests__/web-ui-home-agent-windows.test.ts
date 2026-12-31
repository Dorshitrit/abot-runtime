import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { createConversationWindows } from "../../web-ui/app/components/agents/conversation-windows.js";
// @ts-expect-error Browser-only module has no declaration surface.
import { renderAgentButton } from "../../web-ui/app/components/agents/appearance.js";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";

function railPortrait(top: number) {
  const rail = new FakeElement("section", {} as FakeDocument);
  rail.className = "rail-agents";
  rail.setAttribute("data-rail-agents", "");
  const agent = { id: "two", status: "active", definition: { name: "Researcher" }, workStatus: "idle" };
  rail.innerHTML = `<div data-agents-bar>${renderAgentButton(agent)}</div>`;
  return Object.assign(rail.querySelector(".agents-orb")!, {
    getBoundingClientRect: () => ({ left: 28, right: 60, top, bottom: top + 32, width: 32, height: 32 }),
  });
}

function fixture(railTop?: number) {
  const portrait = railTop === undefined ? null : railPortrait(railTop);
  const observed = new Set<object>();
  let resize!: () => void;
  const viewport = {
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe(node: object) { observed.add(node); }
      disconnect() { observed.clear(); }
    },
    getComputedStyle: () => portrait
      ? { rowGap: "12px", paddingLeft: "380px", paddingRight: "380px" }
      : { rowGap: "12px" },
  };
  const body = portrait ? {
    clientWidth: 1800, clientHeight: 1000,
    getBoundingClientRect: () => ({ left: 200, top: 20, right: 2000, bottom: 1020, width: 1800, height: 1000 }),
  } : {
    getBoundingClientRect: () => ({ left: 280, top: 60, width: content.clientWidth, height: content.clientHeight }),
  };
  const content = Object.assign(new EventTarget(), {
    clientWidth: portrait ? 1800 : 1220, clientHeight: portrait ? 430 : 900, scrollTop: 0,
    getBoundingClientRect() {
      return portrait
        ? { left: 200, top: 20, width: this.clientWidth, height: this.clientHeight }
        : { left: 280, top: 60 };
    },
  });
  const root = {
    hasAttribute: (_name: string) => false,
    previousElementSibling: {},
    offsetHeight: portrait ? 0 : 68,
    closest(selector: string) {
      if (selector === ".home-workspace-content") return content;
      if (selector === ".home-workspace-body") return body;
      return null;
    },
    getBoundingClientRect() {
      // The inline roster no longer has a box after it moves to the navigation rail.
      if (portrait) return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
      const top = content.getBoundingClientRect().top + 180 - content.scrollTop;
      return { top, bottom: top + this.offsetHeight, height: this.offsetHeight };
    },
  };
  const properties = new Map<string, string>();
  const layer = {
    style: {
      width: "", height: "",
      setProperty: (name: string, value: string) => properties.set(name, value),
    },
    get clientWidth() { return parseFloat(this.style.width); },
    get clientHeight() { return parseFloat(this.style.height); },
  };
  const windows = new Map();
  const anchors = new Map([["one", 30], ["two", 1030], ["three", 565]]);
  function anchorFor(id: string) {
    if (portrait) return portrait.closest("[data-agent-id]")?.dataset.agentId === id ? portrait : null;
    const center = anchors.get(id);
    if (center === undefined) return null;
    return { getBoundingClientRect: () => ({ left: content.getBoundingClientRect().left + center - 17, width: 34 }) };
  }
  const onExpansionChange = vi.fn();
  const placement = createConversationWindows({ root, layer, windows, viewport, anchorFor, onExpansionChange });
  placement.setActive(true);
  function open(id: string) {
    const header = Object.assign(new FakeElement("header", {} as FakeDocument), {
      tabIndex: -1, setPointerCapture: vi.fn(),
      offsetHeight: 56, getBoundingClientRect: () => ({ height: 56 }),
    });
    const button = new FakeElement("button", header.ownerDocument);
    header.append(button);
    const style = { top: "", left: "" };
    const left = () => content.getBoundingClientRect().left + (parseFloat(style.left) || 0);
    const chatPortrait = { getBoundingClientRect: () => ({ left: left() + 26, width: 28 }) };
    const node = {
      style, classList: { toggle: vi.fn() },
      getBoundingClientRect: () => ({ left: left() }),
      querySelector(selector: string) {
        if (selector === "[data-agents-expand]") return button;
        if (selector === ".agents-conversation-head") return header;
        return selector === "[data-agent-portrait]" ? chatPortrait : null;
      },
      get offsetWidth() { return Math.min(portrait ? 560 : 520, layer.clientWidth); },
      get offsetHeight() { return parseFloat(properties.get("--agent-window-height") || "0"); },
    };
    const entry = { id, node };
    windows.set(id, entry);
    placement.attach(entry);
    function emit(type: string, fields: Record<string, unknown> = {}) {
      const event = { target: header, preventDefault: vi.fn(), ...fields };
      for (const listener of header.listeners.get(type) || []) listener(event);
      return event;
    }
    return { header, button, node, emit, style: node.style };
  }
  function scroll(top: number) {
    content.scrollTop = top;
    content.dispatchEvent(new Event("scroll"));
  }
  return { body, content, root, layer, open, placement, observed, resize, scroll, anchors, windows, onExpansionChange };
}

test("chats align their portraits below the owning agent regardless of opening order and clamp at both edges", () => {
  const f = fixture();
  const third = f.open("three");
  expect(third.style).toEqual({ left: "525px", top: "260px" });
  const first = f.open("one"), second = f.open("two");
  expect(f.layer.style).toMatchObject({ top: "0px", left: "0px", width: "1220px", height: "900px" });
  expect(first.node.offsetHeight).toBe(540);
  expect(first.style).toEqual({ left: "0px", top: "260px" });
  expect(second.style).toEqual({ left: "700px", top: "260px" });
  expect(third.style).toEqual({ left: "525px", top: "260px" });
  f.windows.delete("one");
  f.placement.layout();
  expect(second.style.left).toBe("700px");
  expect(third.style.left).toBe("525px");
  expect(f.content.scrollTop).toBe(0);
});

test.each([
  { railTop: 24, top: "16px" },
  { railTop: 314, top: "282px" },
  { railTop: 899, top: "444px" },
])("a lone chat opens beside the clicked rail portrait at $railTop within Home", ({ railTop, top }) => {
  const f = fixture(railTop);
  const chat = f.open("two");
  expect(f.layer.style).toMatchObject({ left: "0px", top: "0px", width: "1800px", height: "1000px" });
  expect(chat.node.offsetHeight).toBe(540);
  expect(chat.style).toEqual({ left: "16px", top });
  expect(f.content.scrollTop).toBe(0);
});

test("a rail chat uses the active workspace bounds when Home has no layout", () => {
  const f = fixture(314);
  f.content.clientWidth = 0;
  f.content.clientHeight = 0;
  f.root.hasAttribute = name => name === "data-agent-overlay";
  f.root.offsetHeight = 700;
  f.root.getBoundingClientRect = () => ({ left: 200, top: 0, right: 1100, bottom: 700, width: 900, height: 700 });
  const chat = f.open("two");
  expect(f.layer.style).toMatchObject({ width: "900px", height: "700px" });
  expect(chat.style).toEqual({ left: "16px", top: "144px" });
  expect(f.content.scrollTop).toBe(0);
});

test("a rail chat can cross both gutters and the pinned composer without following the scroller", () => {
  const f = fixture(314);
  const chat = f.open("two");
  chat.emit("pointerdown", { button: 0, pointerId: 7, clientX: 256, clientY: 330 });
  chat.emit("pointermove", { pointerId: 7, clientX: 201, clientY: 20 });
  expect(chat.style).toEqual({ left: "0px", top: "0px" });
  chat.emit("pointermove", { pointerId: 7, clientX: 750, clientY: 500 });
  expect(chat.style).toEqual({ left: "510px", top: "452px" });
  chat.emit("pointermove", { pointerId: 7, clientX: 1999, clientY: 980 });
  chat.emit("lostpointercapture", { pointerId: 7 });
  expect(chat.style).toEqual({ left: "1240px", top: "460px" });
  f.content.clientHeight = 230;
  f.resize();
  f.scroll(370);
  expect(chat.style).toEqual({ left: "1240px", top: "460px" });
  expect(chat.node.offsetHeight).toBe(540);
});

test("rail anchors leave both chats visible and keep dragged positions", () => {
  const f = fixture();
  f.anchors.set("one", -75);
  f.anchors.set("two", -75);
  const first = f.open("one"), second = f.open("two");
  expect(first.style.left).toBe("0px");
  expect(second.style.left).toBe("700px");
  first.emit("keydown", { key: "ArrowRight" });
  f.scroll(50);
  expect(first.style.left).toBe("10px");
  expect(second.style.left).toBe("700px");
});

test("chats follow late, reordered and resized anchors until the user moves them", () => {
  const f = fixture();
  const chat = f.open("linked");
  expect(chat.style.left).toBe("0px");
  f.anchors.set("linked", 450);
  f.placement.layout();
  expect(chat.style.left).toBe("410px");
  f.anchors.set("linked", 620);
  f.placement.layout();
  expect(chat.style.left).toBe("580px");
  f.anchors.set("linked", 380);
  f.resize();
  expect(chat.style.left).toBe("340px");
  chat.emit("keydown", { key: "ArrowLeft" });
  f.anchors.set("linked", 600);
  f.placement.layout();
  expect(chat.style.left).toBe("330px");
});

test("dragging captures one pointer, leaves header controls alone and stays inside Home", () => {
  const { emit, header, button, style } = fixture().open("one");
  const start = { button: 0, pointerId: 8, clientX: 40, clientY: 280 };
  emit("pointerdown", { ...start, target: button });
  emit("pointerdown", { ...start, button: 2 });
  expect(header.setPointerCapture).not.toHaveBeenCalled();
  expect(emit("pointerdown", start).preventDefault).toHaveBeenCalledOnce();
  expect(header.setPointerCapture).toHaveBeenCalledExactlyOnceWith(8);
  expect(header.focus).toHaveBeenCalledWith({ preventScroll: true });
  emit("pointermove", { pointerId: 9, clientX: 400, clientY: 360 });
  expect(style).toEqual({ left: "0px", top: "260px" });
  emit("pointermove", { pointerId: 8, clientX: 400, clientY: 360 });
  expect(style).toEqual({ left: "360px", top: "340px" });
  emit("pointermove", { pointerId: 8, clientX: 2000, clientY: -40 });
  expect(style).toEqual({ left: "700px", top: "0px" });
  emit("lostpointercapture");
  emit("pointermove", start);
  expect(style).toEqual({ left: "700px", top: "0px" });
});

test("keyboard movement survives scrolling and is clamped when Home becomes compact", () => {
  const f = fixture();
  const { header, button, emit, style } = f.open("one");
  const other = f.open("two");
  expect(header.tabIndex).toBe(0);
  expect(header.getAttribute("aria-label")).toMatch(/arrow keys.*Shift/);
  expect(emit("keydown", { target: button, key: "ArrowUp" }).preventDefault).not.toHaveBeenCalled();
  expect(emit("keydown", { key: "Tab" }).preventDefault).not.toHaveBeenCalled();
  expect(emit("keydown", { key: "ArrowRight" }).preventDefault).toHaveBeenCalledOnce();
  emit("keydown", { key: "ArrowUp", shiftKey: true });
  f.scroll(100);
  expect(style).toEqual({ left: "10px", top: "220px" });
  expect(other.style).toEqual({ left: "700px", top: "160px" });
  f.content.clientWidth = 375;
  f.content.clientHeight = 460;
  f.resize();
  expect(other.node.offsetHeight).toBe(320);
  expect(other.style).toEqual({ left: "0px", top: "140px" });
  expect(style).toEqual(other.style);
  expect(f.content.scrollTop).toBe(100);
  f.scroll(300);
  expect(style.top).toBe("0px");
  expect(other.node.offsetHeight).toBe(460);
});

test("opening a chat on a short screen makes room once and leaves later scrolling to the user", () => {
  const f = fixture();
  f.content.clientHeight = 440;
  const chat = f.open("one");
  expect(f.content.scrollTop).toBe(140);
  expect(chat.style.top).toBe("120px");
  expect(chat.node.offsetHeight).toBe(320);
  f.scroll(10);
  f.resize();
  expect(f.content.scrollTop).toBe(10);
});

test("a chat on a screen shorter than the minimum window stays inside the available height", () => {
  const f = fixture();
  f.content.clientHeight = 300;
  const chat = f.open("one");
  expect(f.content.scrollTop).toBe(180);
  expect(chat.style.top).toBe("0px");
  expect(chat.node.offsetHeight).toBe(300);
});

test("hidden windows pause layout, resume on Home and release all observers on disposal", () => {
  const f = fixture();
  const chat = f.open("one");
  for (const node of [f.root, f.content, f.body, f.root.previousElementSibling]) expect(f.observed.has(node)).toBe(true);
  f.placement.setActive(false);
  f.scroll(60);
  f.resize();
  expect(chat.style.top).toBe("260px");
  f.placement.setActive(true);
  expect(chat.style.top).toBe("200px");
  f.placement.dispose();
  expect(f.observed.size).toBe(0);
  f.scroll(150);
  expect(chat.style.top).toBe("200px");
});

test("reading view expands only its chat and restores its dragged position", () => {
  const f = fixture();
  const chat = f.open("three"), other = f.open("one");
  chat.emit("keydown", { key: "ArrowLeft" });
  const floating = { ...chat.style };
  const toggle = () => chat.button.listeners.get("click")![0]!({});
  toggle();
  expect(chat.node.classList.toggle).toHaveBeenCalledWith("is-expanded", true);
  expect(f.onExpansionChange).toHaveBeenCalledOnce();
  expect(chat.style.left).toBe("0px");
  expect(other.node.classList.toggle).not.toHaveBeenCalled();
  chat.emit("keydown", { key: "ArrowRight" });
  f.resize();
  toggle();
  expect(chat.node.classList.toggle).toHaveBeenLastCalledWith("is-expanded", false);
  expect(f.onExpansionChange).toHaveBeenCalledTimes(2);
  expect(chat.style).toEqual(floating);
});
