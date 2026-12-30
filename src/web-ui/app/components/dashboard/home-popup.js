// Home uses a single scrollable content area above its pinned controls.
// Position the fixed panel in viewport coordinates, even after a Home scroll.
function positionHomePopup(trigger, panel, viewport) {
  const bounds = trigger.getBoundingClientRect?.();
  if (!bounds || !viewport) return true;
  if (bounds.width === 0) return false;
  const edge = 8;
  const { innerWidth, innerHeight } = viewport;
  const size = panel.getBoundingClientRect?.();
  if (!size || !panel.style?.setProperty) return true;
  const right = Math.min(innerWidth - bounds.right, innerWidth - edge - size.width);
  // A clipped panel can appear to fit above, then expand and flip below again.
  const height = size.height + (panel.scrollHeight - panel.clientHeight || 0);
  const below = bounds.bottom + edge;
  const above = bounds.top - edge - height;
  const workspace = trigger.closest?.(".home-workspace-panel");
  const workspaceBottom = workspace?.getBoundingClientRect?.().bottom ?? innerHeight;
  const maxBottom = Math.min(innerHeight, workspaceBottom) - 12;
  const placeAbove = below + height > maxBottom && above >= edge;
  // Keep the trigger visible and let a tall panel scroll within its CSS max-height.
  const top = placeAbove ? above : Math.min(below, maxBottom - Math.min(height, 120));
  panel.style.setProperty("--home-popup-right", Math.max(edge, right) + "px");
  const y = Math.max(edge, top);
  panel.style.setProperty("--home-popup-top", y + "px");
  panel.style.setProperty("--home-popup-height", Math.max(0, maxBottom - y) + "px");
  return true;
}

export function createHomePopup({ trigger, panel }) {
  let disclosure;

  function close({ restoreFocus = false } = {}) {
    if (!disclosure) return;
    disclosure.abort();
    disclosure = null;
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function outside(event) {
    if (!trigger.contains(event.target) && !panel.contains(event.target)) close();
  }

  function escape(event) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    close({ restoreFocus: true });
  }

  function open() {
    if (disclosure) return;
    const doc = trigger.ownerDocument;
    const viewport = doc?.defaultView;
    trigger.setAttribute("aria-expanded", "true");
    panel.style?.removeProperty?.("--home-popup-height");
    disclosure = new AbortController();
    const { signal } = disclosure;
    function position() {
      if (!positionHomePopup(trigger, panel, viewport)) close();
    }
    position();
    if (signal.aborted) return;
    doc?.addEventListener?.("pointerdown", outside, { capture: true, signal });
    doc?.addEventListener?.("focusin", outside, { signal });
    doc?.addEventListener?.("keydown", escape, { capture: true, signal });
    trigger.closest?.(".home-workspace-content")?.addEventListener?.("scroll", close, { signal });
    viewport?.addEventListener?.("resize", close, { signal });
    if (!viewport?.ResizeObserver) return;
    const observer = new viewport.ResizeObserver(position);
    observer.observe(trigger);
    observer.observe(panel);
    signal.addEventListener("abort", () => observer.disconnect());
  }

  function toggle() {
    if (disclosure) return close();
    open();
  }

  return { open, close, toggle };
}
