/** Uses the shared server count, including issues outside the loaded inbox page. */
export function createHomeErrorAttention({ dashboardRoot, onOpen }) {
  if (!dashboardRoot) return { mount() {}, render() {} };
  const region = dashboardRoot.ownerDocument.createElement("div");
  region.className = "home-error-attention";
  region.hidden = true;
  region.innerHTML = `<span class="sr-only" role="status" aria-live="polite"></span>
    <button type="button" class="home-error-trigger" aria-controls="notificationsWorkspacePanel">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 10 18H2L12 3Z"></path><path d="M12 9v5M12 17h.01"></path></svg>
      <strong><span></span><span class="home-error-kind"></span></strong>
    </button>`;
  const label = region.querySelector(".sr-only");
  const button = region.querySelector("button");
  const total = button.querySelector("span");
  const kind = button.querySelector(".home-error-kind");
  button.addEventListener("click", () => {
    if (!region.hidden) onOpen();
  });
  dashboardRoot.before(region);
  let previous = "";
  return {
    // Notifications initializes before Home builds its header. Move the same live region on bind.
    mount() {
      dashboardRoot.querySelector("[data-home-errors]")?.append(region);
    },
    render(snapshot) {
      const count = snapshot.unreadErrorCount;
      const visible = snapshot.supported && Number.isSafeInteger(count) && count > 0;
      region.hidden = !visible;
      const description = visible ? `${count} unread ${count === 1 ? "error needs" : "errors need"} your attention` : "";
      if (description === previous) return;
      previous = description;
      label.textContent = description;
      const errors = count === 1 ? "error" : "errors";
      total.textContent = visible ? (count > 99 ? "99+" : String(count)) : "";
      kind.textContent = visible ? ` ${errors}` : "";
      button.title = visible ? `${count} unread ${errors} · Open notifications` : "";
      button.setAttribute("aria-label", button.title);
    },
  };
}
