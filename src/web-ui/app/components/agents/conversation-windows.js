/** Position chats in the visible Home content, independently of its scroll position. */
export function createConversationWindows({ root, layer, windows, viewport, anchorFor }) {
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

  function anchoredLeft(entry, area) {
    const anchor = anchorFor(entry.id)?.getBoundingClientRect();
    if (!anchor?.width) return 0;
    const portrait = entry.node.querySelector("[data-agent-portrait]").getBoundingClientRect();
    const inset = portrait.left + portrait.width / 2 - entry.node.getBoundingClientRect().left;
    return anchor.left + anchor.width / 2 - area.left - inset;
  }

  function layout() {
    if (!active || !windows.size || !content.clientWidth) return;
    const bounds = body.getBoundingClientRect();
    const area = content.getBoundingClientRect();
    const gap = parseFloat(viewport.getComputedStyle(content).rowGap) || 0;
    const belowBar = root.getBoundingClientRect().bottom - area.top + gap;
    const height = content.clientHeight;
    const width = content.clientWidth;
    const top = Math.min(Math.max(0, belowBar), Math.max(0, height - 320));
    const availableHeight = height - top;
    // Keep the Home composer outside the overlay even when a pending approval dock appears.
    Object.assign(layer.style, {
      left: area.left - bounds.left + "px", top: area.top - bounds.top + "px",
      width: width + "px", height: height + "px",
    });
    layer.style.setProperty("--agent-window-height", Math.min(540, availableHeight) + "px");
    for (const entry of windows.values()) {
      if (entry.moved) clamp(entry);
      else clamp(entry, anchoredLeft(entry, area), top);
    }
  }

  function installMovement(entry) {
    const header = entry.node.querySelector(".agents-conversation-head");
    header.tabIndex = 0;
    header.setAttribute("aria-label", "Move conversation: use arrow keys, Shift for larger steps");
    let drag;
    header.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest("button, summary, details, input, textarea, a")) return;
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
      if (event.target !== header) return;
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
