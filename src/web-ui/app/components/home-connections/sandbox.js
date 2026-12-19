import { createConnectionCard } from "./card.js";

function hostObservation(preparation) {
  if (preparation?.state === "idle")
    return { status: "On", tone: "success", hint: "Not checked", detail: "Terminal isolation is enabled. Readiness hasn’t been checked since Runtime started." };
  if (preparation?.state === "preparing") {
    const updating = preparation.operation === "update";
    return { status: updating ? "Updating…" : "Preparing…", tone: "active",
      detail: preparation.message || (updating ? "Updating the sandbox tools." : "Preparing this computer.") };
  }
  if (preparation?.state !== "checked" && preparation?.state !== "finished") throw new Error("Missing sandbox status");
  const host = preparation.status;
  switch (host?.state) {
    case "ready":
      return { status: "Ready at last check", tone: "success", detail: "Terminal isolation is on for this environment." };
    case "setup_required":
      if (host.updateAvailable === true)
        return { status: "Update available", tone: "attention", detail: "Update the sandbox tools in Plugins." };
      return { status: preparation.state === "finished" ? "Setup incomplete" : "Setup needed", tone: "attention",
        detail: "Open Plugins to prepare the sandbox." };
    case "unavailable":
      return { status: "Unavailable", tone: "neutral", detail: host.message || "This computer does not support the terminal sandbox.", stopPolling: true };
    default:
      throw new Error("Missing sandbox status");
  }
}

function sandboxHomeStatus(payload) {
  if (payload?.ok !== true || ![true, false, null].includes(payload.enabled)) throw new Error("Missing sandbox setting");
  if (payload.enabled === false)
    return { status: "Off", tone: "neutral", detail: "Terminal isolation is off for this environment." };
  if (payload.enabled === null)
    return { status: "Unknown", tone: "neutral", detail: "The applied sandbox setting is unavailable." };
  return hostObservation(payload.preparation);
}

export function createSandboxHome({ panel, client, getEnvironmentId, supported, ready, openSettings,
  documentRoot = panel.ownerDocument, page = documentRoot.defaultView, intervalMs = 10_000 }) {
  const card = createConnectionCard({ documentRoot, id: "sandbox", label: "Terminal sandbox", icon: "shield",
    opensDialog: false, defaultAction: "Settings" });
  panel.replaceChildren(card.button);
  panel.hidden = true;
  let active = false, suspended = false, watching = false, generation = 0, environment, timer;

  function canObserve(environmentId) {
    return Boolean(active && !suspended && environmentId && supported() && ready() && client?.getToolSandboxHome &&
      !documentRoot.hidden && documentRoot.visibilityState !== "hidden");
  }

  function sync() {
    const next = getEnvironmentId();
    const visible = canObserve(next);
    if (next === environment && visible === watching) return;
    generation++;
    clearTimeout(timer);
    environment = next;
    watching = visible;
    panel.hidden = !visible;
    if (visible) {
      card.render({ status: "Checking" });
      void read();
    }
  }

  async function read() {
    const id = environment, revision = generation;
    const current = () => revision === generation && id === getEnvironmentId() && canObserve(id);
    if (!current()) { sync(); return; }
    let stopPolling = false;
    try {
      const payload = await client.getToolSandboxHome(id);
      if (!current()) return;
      const status = sandboxHomeStatus(payload);
      stopPolling = status.stopPolling === true;
      card.render(status);
    } catch (error) {
      if (!current()) return;
      const localOnly = error?.status === 401 || error?.status === 403;
      stopPolling = localOnly || [404, 405, 501].includes(error?.status);
      card.render({ status: "Unavailable", detail: localOnly ? "Open ABot locally to view sandbox status."
        : "Sandbox status could not be read." });
    } finally {
      if (current() && !stopPolling) timer = setTimeout(read, intervalMs);
      else if (revision === generation) sync();
    }
  }

  card.button.addEventListener("click", () => {
    if (environment === getEnvironmentId() && canObserve(environment)) void openSettings(environment);
  });
  documentRoot.addEventListener("visibilitychange", sync);
  page?.addEventListener?.("pagehide", () => { suspended = true; sync(); });
  page?.addEventListener?.("pageshow", () => { suspended = false; sync(); });
  return { sync, setActive(value) { active = value; sync(); } };
}
