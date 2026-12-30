import { describe, expect, test, vi } from "vitest";
import { ContextElement } from "./support/composer-context-window-dom.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { bindSessionSearchDisclosure } from "../../web-ui/app/components/session-search-disclosure.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { bindSessionFilters } from "../../web-ui/app/components/session-filters.js";

function searchHarness() {
  const doc = new ContextElement("document");
  const panel = Object.assign(new ContextElement("aside"), { closest: () => null, inert: false });
  const toggle = Object.assign(new ContextElement("button"), {
    ownerDocument: doc, closest: () => panel, focus: vi.fn(),
  });
  const field = Object.assign(new ContextElement("label"), { hidden: true });
  const input = Object.assign(new ContextElement("input"), { focus: vi.fn(), select: vi.fn() });
  bindSessionSearchDisclosure({ toggle, field, input });

  function shortcut(scope: string, modifiers: Record<string, boolean>) {
    const ancestors = scope === "dialog" ? [scope, ".chat-panel"] : [scope];
    const target = Object.assign(new ContextElement("div"), {
      closest: (selector: string) => ancestors.some((name) => selector.includes(name)) ? target : null,
    });
    const event = { key: "k", target, preventDefault: vi.fn(), ...modifiers };
    doc.dispatch("keydown", event);
    return event.preventDefault;
  }
  return { toggle, panel, input, field, shortcut };
}

describe("conversation header", () => {
  test.each(["metaKey", "ctrlKey"])("%s + K reuses the same field and close control", (key) => {
    const { toggle, input, field, shortcut } = searchHarness();
    expect(shortcut(".chat-panel", { [key]: true })).toHaveBeenCalledOnce();
    expect(field.hidden).toBe(false);
    expect(input.focus).toHaveBeenCalledOnce();
    expect(input.select).toHaveBeenCalledOnce();
    expect(toggle.getAttribute("aria-label")).toBe("Close search");
    const escape = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() };
    toggle.dispatch("keydown", escape);
    expect(escape.stopPropagation).toHaveBeenCalledOnce();
    expect(field.hidden).toBe(true);
    expect(toggle.focus).toHaveBeenCalledOnce();
    expect(toggle.getAttribute("aria-label")).toBe("Search conversations");
  });

  test("Escape dismisses a nested menu before clearing the underlying search", () => {
    const { panel, toggle, field } = searchHarness();
    toggle.dispatch("click");
    const escape = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() };
    panel.dispatch("keydown", Object.assign({ defaultPrevented: true }, escape));
    expect(field.hidden).toBe(false);
    expect(escape.stopPropagation).not.toHaveBeenCalled();
    panel.dispatch("keydown", escape);
    expect(field.hidden).toBe(true);
    expect(escape.stopPropagation).toHaveBeenCalledOnce();
  });

  test("leaves other workspaces, closed drawers, dialogs and modified shortcuts alone", () => {
    const { panel, input, shortcut } = searchHarness();
    expect(shortcut(".chat-panel", { ctrlKey: true, altKey: true })).not.toHaveBeenCalled();
    expect(shortcut(".chat-panel", { metaKey: true, defaultPrevented: true })).not.toHaveBeenCalled();
    expect(shortcut(".home-workspace-panel", { metaKey: true })).not.toHaveBeenCalled();
    expect(shortcut("dialog", { metaKey: true })).not.toHaveBeenCalled();
    panel.hidden = true;
    expect(shortcut(".chat-panel", { metaKey: true })).not.toHaveBeenCalled();
    panel.hidden = false;
    panel.inert = true;
    expect(shortcut(".sessions-panel", { ctrlKey: true })).not.toHaveBeenCalled();
    expect(input.focus).not.toHaveBeenCalled();
  });

  test("reuses the refresh action and updates the count and current filter in place", () => {
    const doc = Object.assign(new ContextElement("document"), {
      createElement: (tag: string) => new ContextElement(tag), defaultView: {},
    });
    const panel = Object.assign(new ContextElement("aside"), { ownerDocument: doc });
    const root = { closest: () => panel };
    const trigger = Object.assign(new ContextElement("button"), {
      id: "sessionFilterButton", closest: () => panel,
    });
    const count = Object.assign(new ContextElement("span"), { id: "sessionCount" });
    const menu = Object.assign(new ContextElement("div"), {
      id: "sessionFilterMenu", prepend: (...elements: ContextElement[]) => menu.children.unshift(...elements),
    });
    const refresh = menu.appendChild(new ContextElement("button"));
    panel.append(trigger, count, menu);
    const onSelect = vi.fn();
    const update = bindSessionFilters({ root, onSelect });
    update("all", 35);
    expect(count.textContent).toBe("35");
    expect(menu.children.at(-1)).toBe(refresh);
    for (const [index, mode] of ["all", "unread", "working", "pinned", "archived"].entries()) {
      const button = menu.children[index]!;
      button.dispatch("click");
      expect(onSelect).toHaveBeenLastCalledWith(mode);
      update(mode, index);
      expect(button.getAttribute("aria-current")).toBe("true");
      expect(menu.children.filter((child) => child.getAttribute("aria-current") === "true")).toEqual([button]);
      expect(count.textContent).toBe(String(index));
      expect(trigger.classList.contains("is-filtered")).toBe(index > 0);
    }
  });
});
