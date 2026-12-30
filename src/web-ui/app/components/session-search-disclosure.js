export function bindSessionSearchDisclosure({ toggle, field, input }) {
  function setExpanded(expanded) {
    field.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.title = expanded ? "Close search (Esc)" : "Search conversations";
    toggle.setAttribute("aria-label", expanded ? "Close search" : "Search conversations");
  }

  function closeSearch() {
    setExpanded(false);
    if (input.value) {
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    toggle.focus();
  }

  function openSearch() {
    setExpanded(true);
    input.focus();
    input.select?.();
  }

  toggle.addEventListener("click", () => field.hidden ? openSearch() : closeSearch());
  function onEscape(event) {
    if (field.hidden || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
  }
  input.addEventListener("keydown", onEscape);
  toggle.addEventListener("keydown", onEscape);

  const panel = toggle.closest?.(".sessions-panel");
  panel?.addEventListener("keydown", onEscape);
  const doc = toggle.ownerDocument;
  if (!panel || !doc) return;
  doc.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
    if (panel.hidden || panel.inert || panel.closest("[hidden], [inert]")) return;
    const target = event.target;
    if (target !== doc.body && !target.closest?.(".sessions-panel, .chat-panel")) return;
    if (target.closest?.('dialog, [role="dialog"], [role="menu"], [role="listbox"]')) return;
    event.preventDefault();
    openSearch();
  });
}
