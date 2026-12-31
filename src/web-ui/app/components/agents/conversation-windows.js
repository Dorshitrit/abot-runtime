/** Position chats within Home or over the workspace beside the rail. */
export function createConversationWindows({ root, layer, windows, viewport, anchorFor, onExpansionChange = () => {} }) {
  const content = root.closest(".home-workspace-content");
  const body = root.closest(".home-workspace-body");
  let active = false;

  function clamp(entry, x = entry.x, y = entry.y) {
    if (!layer.clientWidth || !layer.clientHeight) return;
    entry.x = Math.max(0, Math.min(x, layer.clientWidth - entry.node.offsetWidth));
    entry.y = Math.max(0, Math.min(y, layer.clientHeight - entry.node.offsetHeight));
    entry.node.style.left = entry.x + "px";
    entry.node.style.top = entry.y + "px";
  }

  function placeUnmoved(entry, area, inRail, top) {
    const anchor = anchorFor(entry.id)?.getBoundingClientRect();
    // The rail has no box inside the scroller. Start beside the selected
    // portrait and spread additional windows so their headers remain reachable.
    if (inRail) {
      const inset = 16;
      const header = entry.node.querySelector(".agents-conversation-head");
      const y = anchor?.height
        ? anchor.top - area.top + (anchor.height - header.offsetHeight) / 2
        : inset;
      const index = [...windows.keys()].indexOf(entry.id);
      const travel = Math.max(0, layer.clientWidth - entry.node.offsetWidth - 2 * inset);
      const x = inset + index * travel / Math.max(1, windows.size - 1);
      clamp(entry, x, Math.max(inset, Math.min(y, layer.clientHeight - entry.node.offsetHeight - inset)));
      return;
    }
    if (!anchor?.width) return clamp(entry, 0, top);
    if (anchor.left < area.left && windows.size > 1) {
      const index = [...windows.keys()].indexOf(entry.id);
      return clamp(entry, index * (layer.clientWidth - entry.node.offsetWidth) / (windows.size - 1), top);
    }
    const portrait = entry.node.querySelector("[data-agent-portrait]").getBoundingClientRect();
    const inset = portrait.left + portrait.width / 2 - entry.node.getBoundingClientRect().left;
    clamp(entry, anchor.left + anchor.width / 2 - area.left - inset, top);
  }

  function layout() {
    if (!active || !windows.size) return;
    const overlay = root.hasAttribute("data-agent-overlay");
    const area = (overlay ? root : body).getBoundingClientRect();
    if (!area.width || !area.height) return;
    const inRail = overlay || root.offsetHeight === 0;
    // Only the initial position of inline chats depends on the scroller.
    // Moving or maximizing a chat uses all of Home, including the dock.
    const gap = parseFloat(viewport.getComputedStyle(content).rowGap) || 0;
    const belowBar = root.getBoundingClientRect().bottom - area.top + gap;
    const top = inRail ? 0 : Math.min(Math.max(0, belowBar), Math.max(0, content.clientHeight - 320));
    const height = inRail ? area.height * 0.8 : content.clientHeight - top;
    Object.assign(layer.style, {
      left: "0px", top: "0px", width: area.width + "px", height: area.height + "px",
    });
    layer.style.setProperty("--agent-window-height", Math.min(540, area.height, Math.max(320, height)) + "px");
    layer.style.setProperty("--agent-reading-height", area.height - top + "px");
    for (const entry of windows.values()) {
      if (entry.expanded) {
        // Keep the saved floating coordinates untouched while reading.
        entry.node.style.left = "0px";
        entry.node.style.top = top + "px";
      } else if (entry.moved) clamp(entry);
      else placeUnmoved(entry, area, inRail, top);
    }
  }

  function installMovement(entry) {
    const header = entry.node.querySelector(".agents-conversation-head");
    header.tabIndex = 0;
    header.setAttribute("aria-label", "Move conversation: use arrow keys, Shift for larger steps");
    const expand = entry.node.querySelector("[data-agents-expand]");
    expand?.addEventListener("click", () => {
      const log = entry.node.querySelector("[data-agents-messages]");
      const pinned = log && log.scrollHeight - log.scrollTop - log.clientHeight < 8;
      const top = log?.getBoundingClientRect().top;
      const anchor = log && !pinned && [...log.children].find(row => row.getBoundingClientRect().bottom > top);
      const offset = anchor && anchor.getBoundingClientRect().top - top;
      entry.expanded = !entry.expanded;
      entry.node.classList.toggle("is-expanded", entry.expanded);
      expand.setAttribute("aria-pressed", String(entry.expanded));
      expand.title = entry.expanded ? "Restore conversation" : "Expand conversation";
      header.tabIndex = entry.expanded ? -1 : 0;
      layout();
      onExpansionChange();
      if (pinned) log.scrollTop = log.scrollHeight;
      if (anchor) log.scrollTop += anchor.getBoundingClientRect().top - log.getBoundingClientRect().top - offset;
    });
    let drag;
    header.addEventListener("pointerdown", event => {
      if (entry.expanded || event.button !== 0 || event.target.closest("button, summary, details, input, textarea, a")) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: entry.x, top: entry.y };
      header.setPointerCapture(event.pointerId);
      header.focus({ preventScroll: true });
      event.preventDefault();
    });
    header.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      entry.moved = true;
      clamp(entry, drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y);
    });
    header.addEventListener("lostpointercapture", () => { drag = null; });
    header.addEventListener("keydown", event => {
      if (entry.expanded || event.target !== header) return;
      const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!delta) return;
      event.preventDefault();
      entry.moved = true;
      const step = event.shiftKey ? 40 : 10;
      clamp(entry, entry.x + delta[0] * step, entry.y + delta[1] * step);
    });
  }

  const observer = new viewport.ResizeObserver(layout);
  for (const node of [root, content, body, root.previousElementSibling]) {
    if (node) observer.observe(node);
  }
  content.addEventListener("scroll", layout, { passive: true });
  return {
    attach(entry) {
      installMovement(entry);
      if (!root.offsetHeight || root.hasAttribute("data-agent-overlay")) return layout();
      const bottom = root.getBoundingClientRect().bottom - content.getBoundingClientRect().top;
      const gap = parseFloat(viewport.getComputedStyle(content).rowGap) || 0;
      const shortage = bottom + gap + 320 - content.clientHeight;
      if (shortage > 0) content.scrollTop += Math.min(shortage, Math.max(0, bottom - root.offsetHeight));
      layout();
    },
    layout,
    setActive(value) { active = value; layout(); },
    dispose() {
      observer.disconnect();
      content.removeEventListener("scroll", layout);
    },
  };
}
