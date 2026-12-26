import { readFileSync } from "node:fs";
import postcss from "postcss";
import { describe, expect, test, vi } from "vitest";
import { createConversationReasoning } from "../../web-ui/app/components/conversation-reasoning.js";
import { ContextElement } from "./support/composer-context-window-dom.js";

type Disclosure = ContextElement & { open: boolean; inert: boolean };

function setup() {
  const reducedMotion = { matches: false };
  const documentRoot = {
    defaultView: { matchMedia: () => reducedMotion },
    createElement: (tag: string) => Object.assign(new ContextElement(tag), {
      open: false,
      inert: false,
    }),
  } as unknown as Document;
  const view = createConversationReasoning({ documentRoot });
  const message = { id: "thought-1", thinkingText: "A thought with more detail." };
  const render = () => {
    view.beginRender([message]);
    return view.createNode(message) as unknown as Disclosure;
  };
  return { view, message, render, reducedMotion };
}

describe("conversation reasoning disclosure", () => {
  test("clips the top of a full-height body in the collapsed two-line window", () => {
    const url = new URL("../../web-ui/app/styles/26-message-content.css", import.meta.url);
    const css = postcss.parse(readFileSync(url, "utf8"));
    const styles: Record<string, Record<string, string>> = {};
    css.walkRules((rule) => {
      const props = styles[rule.selector] ??= {};
      rule.walkDecls(({ prop, value }) => { props[prop] = value; });
    });
    const closed = ".conversation-reasoning:not([open])";
    expect(styles[`${closed} > summary`]).toMatchObject({
      display: "flex", "flex-direction": "column", "justify-content": "flex-end",
      "max-height": "2lh", overflow: "clip",
    });
    expect(styles[`${closed} .thinking-body`]).toMatchObject({ flex: "none" });
    expect(styles[`${closed} .thinking-body`]).not.toHaveProperty("-webkit-line-clamp");
  });

  test("animates only upward overflow, caps bursts and stops on expansion", () => {
    const { view, message, render, reducedMotion } = setup();
    const node = render();
    const summary = Object.assign(node.children[0], { clientHeight: 44 });
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    const content = Object.assign(summary.children[0], { animate });
    // Simulate layout before and after each Markdown replacement.
    const top = vi.fn(() => 0);
    Object.defineProperty(content, "offsetTop", { get: top });
    function append(before: number, after: number) {
      top.mockReset().mockReturnValueOnce(before).mockReturnValueOnce(after);
      message.thinkingText += " More detail";
      view.update([message]);
    }
    append(2, 2);
    append(-18, 2);
    expect(animate).not.toHaveBeenCalled();
    append(2, -18);
    expect(animate).toHaveBeenCalledWith([
      { transform: "translateY(20px)" }, { transform: "translateY(0)" },
    ], expect.any(Object));
    append(-18, -100);
    expect(cancel).toHaveBeenCalledOnce();
    expect(animate).toHaveBeenLastCalledWith([
      { transform: "translateY(22px)" }, { transform: "translateY(0)" },
    ], expect.any(Object));
    node.open = true;
    node.dispatch("toggle");
    expect(cancel).toHaveBeenCalledTimes(2);
    append(-100, -120);
    node.open = false;
    node.dispatch("toggle");
    reducedMotion.matches = true;
    append(-120, -140);
    expect(animate).toHaveBeenCalledTimes(2);
    expect(summary.getAttribute("aria-label")).toBe(message.thinkingText);
  });

  test("the text is the native disclosure, with no separate control or title", () => {
    const { render, message } = setup();
    const node = render();
    const summary = node.children[0];
    expect(node.tagName).toBe("details");
    expect(node.open).toBe(false);
    expect(summary.tagName).toBe("summary");
    expect(summary.getAttribute("aria-label")).toBe(message.thinkingText);
    expect(summary.children[0].className).toBe("thinking-body");
    expect((summary.children[0] as Disclosure).inert).toBe(true);
    expect(node.querySelector("button")).toBeNull();
  });

  test("keeps the user's expansion across streaming updates and ignores stale toggles", () => {
    const { render, message } = setup();
    const first = render();
    first.open = true;
    first.dispatch("toggle");
    expect((first.children[0].children[0] as Disclosure).inert).toBe(false);
    message.thinkingText += " Another streamed sentence.";
    const updated = render();
    expect(updated.open).toBe(true);
    first.open = false;
    first.dispatch("toggle");
    expect(render().open).toBe(true);
    const current = render();
    current.open = false;
    current.dispatch("toggle");
    expect(render().open).toBe(false);
  });

  test("forgets expansion when a message leaves the view or the session resets", () => {
    const { view, render } = setup();
    for (const clear of [() => view.beginRender([]), () => view.reset()]) {
      const node = render();
      node.open = true;
      node.dispatch("toggle");
      clear();
      expect(render().open).toBe(false);
    }
    expect(view.createNode({ id: "empty" })).toBeNull();
  });

  test("mounts an empty hidden disclosure and updates each bound message independently", () => {
    const { view } = setup();
    const first = { id: "first", thinkingText: "" };
    const second = { id: "second", thinkingText: "Old thought" };
    view.beginRender([first, second]);
    const empty = view.createNode(first, { allowEmpty: true }) as unknown as Disclosure;
    const other = view.createNode(second) as unknown as Disclosure;
    expect(empty.hidden).toBe(true);
    first.thinkingText = "First thought";
    second.thinkingText = "Updated second thought";
    expect(view.update([first, second])).toBe(true);
    expect(empty.hidden).toBe(false);
    expect(empty.children[0].getAttribute("aria-label")).toBe(first.thinkingText);
    expect(other.children[0].getAttribute("aria-label")).toBe(second.thinkingText);
  });

  test("skips identical text and leaves detached disclosures untouched after reset", () => {
    const { view, message, render } = setup();
    const node = render();
    const content = node.children[0].children[0];
    expect(view.update([message])).toBe(false);
    expect(node.children[0].children[0]).toBe(content);
    view.reset();
    message.thinkingText = "New conversation's thought";
    expect(view.update([message])).toBe(false);
    expect(node.children[0].getAttribute("aria-label")).toBe("A thought with more detail.");
  });
});
