import { escapeHtml as html } from "../../lib/text-format.js";
import { currentAgentNotice } from "./agent-notices.js";
import { agentHoverWork } from "./appearance.js";

function workPreview(agent, notice) {
  if (notice?.kind === "thinking") return { label: notice.text, text: "" };
  if (notice?.kind === "work") return { label: "Update", text: notice.text };
  if (notice?.kind === "approval") return { label: notice.text, text: "" };
  return agentHoverWork(agent);
}

function previewMarkup(agent) {
  const notice = currentAgentNotice(agent);
  const message = notice?.kind === "reply" ? notice.text : agent.latestAgentMessage;
  const work = workPreview(agent, notice);
  const lastMessage = message ? `<p dir="auto">${html(message)}</p>` : "";
  const status = work ? `<small><span>${html(work.label)}</span> <bdi dir="auto">${html(work.text)}</bdi></small>` : "";
  return `<strong dir="auto">${html(agent.definition.name)}</strong>${lastMessage}${status}`;
}

/** The composer and rail live outside the scrollable part of Home.
 * Keep popovers inside the visible portion even on very short windows. */
export function agentPopupPosition(bounds, row, height) {
  const gap = 8;
  const below = bounds.bottom - row.bottom - gap;
  const above = row.top - bounds.top - gap;
  if (below >= Math.min(height, 160) || (below >= 100 && below >= above)) {
    return { top: row.height + gap, maxHeight: below };
  }
  if (above >= 100) return { top: -gap - Math.min(height, above), maxHeight: above };
  return { top: bounds.top - row.top, maxHeight: bounds.height };
}

let previewId = 0;

export function createAgentBarPopovers({ root, documentRoot, viewport, populate }) {
  const popup = root.querySelector(".agents-bar-popup");
  const tooltip = root.querySelector(".agents-hover");
  const close = popup.querySelector("[data-bar-close]");
  const scrollArea = root.closest(".home-workspace-content");
  const rail = documentRoot.querySelector?.(".rail-actions");
  tooltip.id = `agents-preview-${++previewId}`;
  let model, opener, kind, hovered;

  function hideHover() {
    hovered?.removeAttribute("aria-describedby");
    hovered = null;
    tooltip.hidden = true;
  }
  function dismiss() {
    const hadPreview = Boolean(hovered);
    hideHover();
    if (!opener) return hadPreview;
    popup.hidden = true;
    opener.setAttribute("aria-expanded", "false");
    opener = null;
    kind = "";
    return true;
  }
  function positionBesideRail(element) {
    const anchor = (opener || hovered).getBoundingClientRect();
    const bounds = rail.getBoundingClientRect();
    if (anchor.bottom <= bounds.top || anchor.top >= bounds.bottom) { dismiss(); return; }
    const maxHeight = viewport.innerHeight - 24;
    const height = Math.min(element.scrollHeight + 2, maxHeight);
    element.style.maxHeight = maxHeight + "px";
    element.style.top = Math.max(12, Math.min(anchor.top, viewport.innerHeight - height - 12)) + "px";
    element.style.left = "";
  }
  function reposition() {
    if (!opener && !hovered) return;
    const element = opener ? popup : tooltip;
    if (rail?.contains(root)) return positionBesideRail(element);
    const row = root.getBoundingClientRect();
    const bounds = scrollArea?.getBoundingClientRect() || { top: 0, bottom: viewport.innerHeight, height: viewport.innerHeight };
    if (row.bottom <= bounds.top || row.top >= bounds.bottom) { dismiss(); return; }
    const position = agentPopupPosition(bounds, row, element.scrollHeight + 2);
    element.style.maxHeight = `${position.maxHeight}px`;
    element.style.top = `${position.top}px`;
    if (!hovered) return;
    const button = hovered.getBoundingClientRect();
    const center = button.left - row.left + (button.width - tooltip.offsetWidth) / 2;
    tooltip.style.left = `${Math.max(0, Math.min(center, row.width - tooltip.offsetWidth))}px`;
  }
  function hover(id, target) {
    hideHover();
    if (opener || !target.closest(".agents-bar-list")) return;
    const agent = model?.shown.find(item => item.id === id);
    if (!agent) return;
    hovered = target;
    target.setAttribute("aria-describedby", tooltip.id);
    tooltip.innerHTML = previewMarkup(agent);
    tooltip.hidden = false;
    reposition();
  }
  function restoreFocus() {
    const target = opener;
    dismiss();
    target?.focus({ preventScroll: true });
  }
  function show(trigger) {
    if (trigger === opener) { dismiss(); return; }
    hideHover();
    kind = trigger.dataset.barPopup;
    if (!popup.contains(trigger)) {
      opener?.setAttribute("aria-expanded", "false");
      opener = trigger;
      opener.setAttribute("aria-expanded", "true");
    }
    populate(kind);
    popup.hidden = false;
    popup.scrollTop = 0;
    reposition();
    close.focus({ preventScroll: true });
  }
  function onClick(event) {
    const target = event.target.closest("button");
    if (!target) return;
    if (target === close) { restoreFocus(); return; }
    if (target.dataset.barPopup) { show(target); return; }
    dismiss();
  }
  function onKey(event) {
    if (event.key !== "Escape" || (!opener && !hovered)) return;
    event.stopPropagation();
    restoreFocus();
  }
  function onOutside(event) {
    if (!root.contains(event.target)) dismiss();
  }
  function refresh(next) {
    model = next;
    if (hovered && !root.contains(hovered)) hideHover();
    if (hovered) hover(hovered.dataset.agentId, hovered);
    if (!opener) return;
    if (opener.hidden || (kind === "directory" && !model.available.length)) { dismiss(); return; }
    populate(kind);
    reposition();
  }
  function previewAgent(event) {
    const button = event.target.closest("[data-agent-id]");
    if (button) hover(button.dataset.agentId, button);
  }
  root.addEventListener("pointerover", previewAgent);
  root.addEventListener("focusin", previewAgent);
  root.addEventListener("pointerout", hideHover);
  root.addEventListener("focusout", hideHover);
  root.addEventListener("click", onClick);
  root.addEventListener("keydown", onKey);
  documentRoot.addEventListener("pointerdown", onOutside);
  documentRoot.addEventListener("focusin", onOutside);
  scrollArea?.addEventListener("scroll", reposition);
  rail?.addEventListener("scroll", reposition);
  viewport.addEventListener("resize", reposition);
  return {
    hover, hideHover, dismiss, isOpen: () => !!(opener || hovered), refresh, reposition,
    dispose() {
      dismiss();
      root.removeEventListener("pointerover", previewAgent);
      root.removeEventListener("focusin", previewAgent);
      root.removeEventListener("pointerout", hideHover);
      root.removeEventListener("focusout", hideHover);
      root.removeEventListener("click", onClick);
      root.removeEventListener("keydown", onKey);
      documentRoot.removeEventListener("pointerdown", onOutside);
      documentRoot.removeEventListener("focusin", onOutside);
      scrollArea?.removeEventListener("scroll", reposition);
      rail?.removeEventListener("scroll", reposition);
      viewport.removeEventListener("resize", reposition);
    },
  };
}
