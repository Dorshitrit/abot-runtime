function syncTriggerFields(root) {
  const trigger = root.querySelector('[name="triggerKind"]');
  if (!trigger) return;
  const kind = trigger.value || trigger.querySelector("[selected]")?.value || "manual";
  for (const field of root.querySelectorAll("[data-trigger-for]"))
    field.hidden = !field.dataset.triggerFor.split(" ").includes(kind);
  const label = root.querySelector("[data-trigger-label]");
  const names = { timer: "Delay (minutes)", interval: "Every (minutes)", once: "Date and time" };
  if (label) label.textContent = names[kind] || "Time";
}

function studioKeys(root, event) {
  const tab = event.target.closest("[data-studio-tab]");
  if (!tab) return;
  const tabs = [...root.querySelectorAll("[data-studio-tab]")];
  const index = tabs.indexOf(tab);
  const positions = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
    Home: 0, End: tabs.length - 1 };
  const target = tabs[positions[event.key]];
  if (!target) return;
  event.preventDefault();
  target.focus();
}

/** These are presentation choices only. The controller owns the automation, run and node. */
export function createStudioViews(root, camera, closePalette) {
  let tab = "workflow";
  let palette = false;
  let expanded = false;
  let moveAvailable = false;

  function layout() {
    const panel = root.querySelector('[id="studio-workflow-panel"]');
    if (!panel) return;
    panel.dataset.expanded = String(expanded);
    const picker = panel.querySelector(".studio-palette");
    const inspector = panel.querySelector('[id="studio-step-panel"]');
    const toggle = panel.querySelector('[data-action="toggle-panel"]');
    if (picker) picker.hidden = !palette;
    if (inspector) inspector.hidden = palette;
    const selected = panel.querySelector('[aria-controls="studio-step-panel"]');
    selected?.setAttribute("aria-expanded", String(!palette && Boolean(inspector)));
    const move = panel.querySelector('[data-action="move-to-slot"]');
    if (move) move.hidden = !moveAvailable;
    toggle?.setAttribute("aria-pressed", String(expanded));
  }

  function showPalette(show, allowMove = false) {
    moveAvailable = allowMove;
    camera.capture();
    palette = show;
    layout();
    camera.restore();
    const focus = allowMove ? '[data-action="move-to-slot"]' : "[data-palette-agent]";
    if (!show && root.querySelector(".automation-step-dock")) return;
    const fallback = root.querySelector('[data-action="edit-step"]') || root.querySelector('[data-action="add-step"]');
    (show ? root.querySelector(focus) : fallback)?.focus({ preventScroll: true });
  }

  function togglePanel() {
    camera.capture();
    expanded = !expanded;
    layout();
    camera.restore();
    root.querySelector(expanded ? ".automation-editor-layout" : ".automation-workspace")?.scrollIntoView?.({ block: "start" });
  }

  function closeMenu(event) {
    const menu = root.querySelector(".automation-editor-management");
    if (!menu?.open || event.target.closest("summary") === menu.querySelector("summary")) return;
    if (!menu.contains(event.target) || event.target.closest("button")) menu.open = false;
  }

  root.addEventListener("click", closeMenu);
  root.addEventListener("change", (event) => {
    if (event.target.matches('[name="triggerKind"]')) syncTriggerFields(root);
  });
  root.addEventListener("keydown", (event) => {
    studioKeys(root, event);
    if (event.key !== "Escape" || event.defaultPrevented || event.target.closest(".automation-step-dialog")) return;
    const menu = root.querySelector(".automation-editor-management");
    if (menu?.open) { menu.open = false; menu.querySelector("summary").focus(); return; }
    if (palette) { closePalette(); return; }
    if (expanded) togglePanel();
  });

  return {
    reset() { tab = "workflow"; palette = false; expanded = false; },
    get tab() { return tab; },
    select(name) { tab = name; palette = false; expanded = false; },
    sync(nodeChanged) {
      if (nodeChanged) palette = false;
      syncTriggerFields(root);
      layout();
    },
    showPalette, togglePanel,
  };
}
