import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { createConversationWindows } from "../../web-ui/app/components/agents/conversation-windows.js";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";

function fixture() {
  const observed = new Set<object>();
  let resize!: () => void;
  const viewport = {
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe(node: object) { observed.add(node); }
      disconnect() { observed.clear(); }
    },
    getComputedStyle: () => ({ rowGap: "12px" }),
  };
  const body = { getBoundingClientRect: () => ({ left: 200, top: 20 }) };
  const content = Object.assign(new EventTarget(), {
    clientWidth: 1220, clientHeight: 900, scrollTop: 0,
    getBoundingClientRect: () => ({ left: 280, top: 60 }),
  });
  const root = {
    previousElementSibling: {},
    offsetHeight: 68,
    closest(selector: string) {
      if (selector === ".home-workspace-content") return content;
      if (selector === ".home-workspace-body") return body;
      return null;
    },
    getBoundingClientRect() {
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
    const center = anchors.get(id);
    if (center === undefined) return null;
    return { getBoundingClientRect: () => ({ left: content.getBoundingClientRect().left + center - 17, width: 34 }) };
  }
  const placement = createConversationWindows({ root, layer, windows, viewport, anchorFor });
  placement.setActive(true);
  function open(id: string) {
    const header = Object.assign(new FakeElement("header", {} as FakeDocument), {
      tabIndex: -1, setPointerCapture: vi.fn(),
    });
    const button = new FakeElement("button", header.ownerDocument);
    header.append(button);
    const style = { top: "", left: "" };
    const left = () => content.getBoundingClientRect().left + (parseFloat(style.left) || 0);
    const portrait = { getBoundingClientRect: () => ({ left: left() + 26, width: 28 }) };
    const node = {
      style,
      getBoundingClientRect: () => ({ left: left() }),
      querySelector(selector: string) {
        if (selector === ".agents-conversation-head") return header;
        return selector === "[data-agent-portrait]" ? portrait : null;
      },
      get offsetWidth() { return Math.min(520, layer.clientWidth); },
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
  return { body, content, root, layer, open, placement, observed, resize, scroll, anchors, windows };
}

test("chats align their portraits below the owning agent regardless of opening order and clamp at both edges", () => {
  const f = fixture();
  const third = f.open("three");
  expect(third.style).toEqual({ left: "525px", top: "260px" });
  const first = f.open("one"), second = f.open("two");
  expect(f.layer.style).toMatchObject({ top: "40px", left: "80px", width: "1220px", height: "900px" });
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
