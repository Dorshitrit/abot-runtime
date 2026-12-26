import { isNearScrollEnd, pinScrollToEnd } from "../ui-behavior.js";

/** The message viewport shrinks as the plan opens, independently of message renders. */
export function createConversationScroll({ dom, viewport, scrollBehavior, getHistoryPager, notify }) {
  const { messagesList: list, jumpToLatestButton: jump, composerPlan: plan } = dom;
  let bound = false;
  let following = true;
  let holdingPosition = false;
  let settleVersion = 0;
  let pinnedTop;

  function hasPlan() {
    return Boolean(plan && !plan.hidden);
  }

  function atEnd() {
    return isNearScrollEnd(list, hasPlan() ? 1 : undefined);
  }

  function canFollow() {
    if (holdingPosition || getHistoryPager()?.hasNewer()) return false;
    if (!following) return false;
    // A reader can scroll up between a render and the next queued frame.
    if (!hasPlan() || pinnedTop == null || atEnd()) return true;
    return list.scrollTop >= pinnedTop - 1;
  }

  function updateEdges() {
    if (!plan || scrollBehavior) return;
    const visible = hasPlan() && list.clientHeight > 0;
    list.classList.toggle("has-content-above", visible && list.scrollTop > 1);
    list.classList.toggle("has-content-below", visible && !isNearScrollEnd(list, 1));
  }

  function updateIndicators() {
    const newer = getHistoryPager()?.hasNewer();
    if (scrollBehavior) {
      if (newer) jump.hidden = false;
      return;
    }
    const overflow = list.scrollHeight - list.clientHeight;
    jump.hidden = !newer && (following || overflow <= (hasPlan() ? 1 : 24));
    updateEdges();
  }

  function pin() {
    pinScrollToEnd(list);
    pinnedTop = list.scrollTop;
    updateIndicators();
  }

  function toEnd() {
    if (scrollBehavior) return scrollBehavior.toEnd();
    holdingPosition = false;
    following = true;
    pin();
    const version = ++settleVersion;
    // Let newly rendered media and message controls settle, unless the reader left.
    function settle(remaining) {
      if (version !== settleVersion || !canFollow()) return;
      pin();
      if (remaining > 1) viewport.requestAnimationFrame(() => settle(remaining - 1));
    }
    viewport.requestAnimationFrame(() => settle(2));
  }

  function capture() {
    if (holdingPosition || getHistoryPager()?.hasNewer()) return { top: list.scrollTop, follow: false };
    return { top: list.scrollTop, follow: canFollow() || atEnd() };
  }

  function restore({ top, follow }) {
    if (scrollBehavior) {
      scrollBehavior.afterRender();
      updateIndicators();
      return;
    }
    if (follow) return toEnd();
    following = false;
    settleVersion++;
    list.scrollTop = top;
    updateIndicators();
  }

  function preserveScroll(change) {
    const bounds = list.getBoundingClientRect();
    const rows = () => [...list.querySelectorAll("[data-message-id]")];
    const anchor = rows().find(node => node.getBoundingClientRect().bottom > bounds.top);
    const id = anchor?.dataset.messageId;
    const offset = anchor?.getBoundingClientRect().top ?? 0;
    const previousTop = list.scrollTop;
    holdingPosition = true;
    following = false;
    settleVersion++;
    change();
    const restored = rows().find(node => node.dataset.messageId === id);
    list.scrollTop = restored ? list.scrollTop + restored.getBoundingClientRect().top - offset : previousTop;
    scrollBehavior?.preservePosition?.();
    updateIndicators();
  }

  function onLayoutChange() {
    if (scrollBehavior) return scrollBehavior.onLayoutChange?.();
    if (canFollow()) return toEnd();
    updateIndicators();
  }

  function onResize() {
    if (!hasPlan() || !list.clientHeight) return updateEdges();
    if (scrollBehavior) return scrollBehavior.onLayoutChange?.();
    if (canFollow()) return pin();
    updateIndicators();
  }

  function onScroll() {
    if (hasPlan() && !list.clientHeight) return;
    holdingPosition = false;
    // Scroll events from our own pin can arrive after another frame of the
    // disclosure animation, when the scrollable height has already changed.
    const delayedPin = hasPlan() && following && list.scrollTop === pinnedTop;
    if (!delayedPin) following = !getHistoryPager()?.hasNewer() && atEnd();
    if (following) pinnedTop = list.scrollTop;
    else settleVersion++;
    updateIndicators();
  }

  function jumpToLatest() {
    const pager = getHistoryPager();
    if (!pager?.hasNewer()) return toEnd();
    void pager.latest().then(toEnd).catch(() => notify("Could not load latest messages", "failed"));
  }

  function focusMessage(id) {
    const row = [...list.querySelectorAll(".message-row")].find(node => node.dataset.messageId === id);
    if (!row) return notify("The referenced message is unavailable.", "failed");
    // Cancel any pending bottom pin from the initial history render.
    following = false;
    settleVersion++;
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center", behavior: "instant" });
    updateIndicators();
  }

  function bind() {
    if (bound) return;
    bound = true;
    jump.addEventListener("click", jumpToLatest);
    if (!scrollBehavior) list.addEventListener("scroll", onScroll, { passive: true });
    if (plan && viewport.ResizeObserver) new viewport.ResizeObserver(onResize).observe(list);
  }

  function reset() {
    holdingPosition = false;
    following = true;
    pinnedTop = undefined;
    settleVersion++;
    updateEdges();
  }

  function empty() {
    reset();
    updateIndicators();
    scrollBehavior?.afterRender();
  }

  return { bind, capture, restore, onLayoutChange, preserveScroll, reset, empty, focusMessage };
}
