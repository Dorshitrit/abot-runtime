import { createSystemHostVisibility } from "./system-host/visibility.js";

/** Only the lightweight preparation snapshot is observed. Each mount and explicit action revokes older reads. */
export function createSandboxPreparationObserver({ read, receive, unavailable, onVisit, isPending }) {
  let element, visibility, visible = false, revision = 0, timer;
  function invalidate() {
    revision++;
    clearTimeout(timer);
  }
  async function refresh({followUp = false} = {}) {
    invalidate();
    if (!visibility?.isVisible()) return;
    const requested = revision;
    const current = () => requested === revision && visibility?.isVisible();
    try {
      const response = await read();
      if (current()) receive(response?.preparation, response?.observation);
    } catch {
      if (current()) unavailable();
    } finally {
      if (current() && (followUp || isPending())) timer = setTimeout(refresh, 1500);
    }
  }
  function syncVisibility() {
    const next = visibility.isVisible();
    if (visible === next) return;
    visible = next;
    invalidate();
    if (visible) {
      onVisit();
      void refresh();
    }
  }
  function mount(root) {
    invalidate();
    visibility?.dispose();
    visibility = undefined;
    visible = false;
    element = root;
    if (!element || !read) return;
    visibility = createSystemHostVisibility({
      documentRoot: element.ownerDocument, getRoot: () => element,
      isActive: () => element.isConnected, onChange: syncVisibility,
    });
    visibility.watch();
    syncVisibility();
  }
  return { mount, invalidate, refresh };
}
