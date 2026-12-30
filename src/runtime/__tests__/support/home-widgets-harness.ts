import { vi } from "vitest";
import { FakeElement } from "./fake-element.js";

export class HomeWidgetElement extends FakeElement {
  get type() { return super.type; }
  set type(value: string) { this.setAttribute("type", value); }
  get parentNode() { return this.parentElement; }

  get classList() {
    return {
      contains: (name: string) => this.className.split(/\s+/).includes(name),
      add: (...names: string[]) => {
        this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" ");
      },
      remove: (...names: string[]) => {
        this.className = this.className.split(/\s+/).filter((name) => !names.includes(name)).join(" ");
      },
      toggle: (name: string, force?: boolean) => {
        const enabled = force ?? !this.classList.contains(name);
        if (enabled) this.classList.add(name);
        else this.classList.remove(name);
        return enabled;
      },
    };
  }

  get innerHTML() { return super.innerHTML; }
  set innerHTML(value: string) {
    super.innerHTML = value;
    upgradeWidgetDescendants(this);
  }

  get firstChild() { return this.children[0] ?? null; }
  get nextSibling() {
    if (!this.parentElement) return null;
    const position = this.parentElement.children.indexOf(this);
    return this.parentElement.children[position + 1] ?? null;
  }

  get isConnected(): boolean {
    return this.ownerDocument.documentElement.contains(this);
  }

  append(...nodes: FakeElement[]) {
    for (const node of nodes) super.append(node);
  }

  appendChild(node: FakeElement) {
    this.append(node);
    return node;
  }

  insertBefore(node: FakeElement, reference: FakeElement | string | null) {
    if (reference !== null && !this.children.includes(reference))
      throw new Error("insertBefore requires a child of this parent");
    if (node === reference) return node;
    node.remove();
    const position = reference ? this.children.indexOf(reference) : -1;
    this.children.splice(position < 0 ? this.children.length : position, 0, node);
    node.parentElement = this;
    return node;
  }

  removeChild(node: FakeElement) {
    node.remove();
    return node;
  }

  replaceChildren(...nodes: FakeElement[]) {
    this.innerHTML = "";
    this.append(...nodes);
  }

  before(node: FakeElement) {
    (this.parentElement as HomeWidgetElement | null)?.insertBefore(node, this);
  }

  removeEventListener(name: string, listener: (event: any) => void) {
    this.listeners.set(name, (this.listeners.get(name) ?? []).filter((entry) => entry !== listener));
  }

  matches(selector: string) {
    for (const [name, value] of Object.entries(this.dataset))
      this.attributes.set(`data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`, value);
    return selector.split(",").some((entry) => super.matches(entry.trim()));
  }

  removeAttribute(name: string) {
    super.removeAttribute(name);
    if (name === "hidden") this.hidden = false;
    if (name === "inert") this.inert = false;
    if (name === "disabled") this.disabled = false;
  }
}

function upgradeWidgetDescendants(root: FakeElement) {
  for (const child of root.children) {
    if (typeof child === "string") continue;
    Object.setPrototypeOf(child, HomeWidgetElement.prototype);
    upgradeWidgetDescendants(child);
  }
}

export function createHomeWidgetsHarness(width = 720, hasMatchMedia = true, height = 900) {
  type MediaListener = (event: { matches: boolean }) => void;
  function createMedia(matches: () => boolean) {
    const listeners = new Set<MediaListener>();
    return {
      listeners,
      get matches() { return matches(); },
      addEventListener: vi.fn((event: string, listener: MediaListener) => {
        if (event === "change") listeners.add(listener);
      }),
      removeEventListener: vi.fn((event: string, listener: MediaListener) => {
        if (event === "change") listeners.delete(listener);
      }),
    };
  }
  const media = createMedia(() => width <= 795);
  const accountsMedia = createMedia(() => media.matches || height <= 550);
  const mediaListeners = media.listeners;
  const viewport = Object.assign(new EventTarget(), {
    ...(hasMatchMedia ? { matchMedia: vi.fn((query: string) =>
      query === "(max-width: 795px), (max-height: 550px)" ? accountsMedia : media) } : {}),
  });
  const documentRoot = {} as FakeElement["ownerDocument"] & {
    defaultView: typeof viewport;
    addEventListener: (name: string, listener: () => void) => void;
    removeEventListener: (name: string, listener: () => void) => void;
  };
  const documentListeners = new Map<string, Set<() => void>>();
  documentRoot.addEventListener = (name, listener) => {
    const listeners = documentListeners.get(name) ?? new Set();
    listeners.add(listener);
    documentListeners.set(name, listeners);
  };
  documentRoot.removeEventListener = (name, listener) => documentListeners.get(name)?.delete(listener);
  documentRoot.defaultView = viewport;
  documentRoot.createElement = (tag) => new HomeWidgetElement(tag, documentRoot);
  documentRoot.documentElement = documentRoot.createElement("html");
  documentRoot.body = documentRoot.createElement("body");
  documentRoot.documentElement.append(documentRoot.body);
  documentRoot.activeElement = documentRoot.body;
  const createElement = (tag: string) => documentRoot.createElement(tag) as HomeWidgetElement;
  const homeRegion = createElement("main");
  const root = createElement("div");
  const content = createElement("div");
  const sourceParent = createElement("section");
  const source = createElement("section");
  const action = createElement("button");
  const following = createElement("section");
  const composer = createElement("textarea");
  source.className = "existing-component";
  sourceParent.className = "existing-component-parent";
  action.setAttribute("data-existing-action", "request-123");
  action.textContent = "Open request";
  source.append(action);
  sourceParent.append(source, following);
  content.append(sourceParent);
  composer.value = "Keep my unsent draft";
  root.append(content, composer);
  homeRegion.append(root);
  documentRoot.body.append(homeRegion);
  const actionListener = vi.fn();
  root.addEventListener("click", (event) => {
    const clicked = event.target.closest("[data-existing-action]");
    if (clicked) actionListener(clicked.dataset.existingAction);
  });

  return {
    root, content, homeRegion, sourceParent, source, following, action, composer,
    documentRoot, viewport, media, mediaListeners, actionListener, createElement,
    button: (id = "computer") => root.querySelector(`[data-home-widget="${id}"]`) as HomeWidgetElement | null,
    dialog: () => root.querySelector("dialog.home-widget-dialog") as HomeWidgetElement | null,
    accountsMedia,
    resize(nextWidth: number, nextHeight = height) {
      const queries = [media, accountsMedia];
      const previous = queries.map(query => query.matches);
      width = nextWidth;
      height = nextHeight;
      queries.forEach((query, index) => {
        if (previous[index] === query.matches) return;
        for (const listener of query.listeners) listener({ matches: query.matches });
      });
    },
  };
}
