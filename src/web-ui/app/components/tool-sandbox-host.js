import { confirmDialog } from "./confirmation-dialog.js";
import { createSandboxPreparationObserver } from "./tool-sandbox-preparation.js";
import { createSandboxAutoUpdateControl } from "./tool-sandbox-auto-update.js";

const descriptions = {
  darwin: "ABot will download verified Lima and Ubuntu releases and start a private Linux VM with a 12 GiB virtual disk.",
  win32: "ABot will download a verified Ubuntu image and create its own WSL 2 distribution. This uses several gigabytes of disk space.",
  linux: "ABot will install the sandbox helper, bubblewrap, Node.js and npm. It will configure systemd resource limits and a 512 MiB scratch area. Linux may request administrator approval.",
};
const labels = { ready: "Ready", setup_required: "Setup needed", unavailable: "Unavailable" };
const uncertainMessage = "Setup could not be confirmed. Check this computer again before retrying.";
const uncertainUpdate = "The update could not be confirmed. Check this computer again before retrying.";
const updateConfirmation = {
  darwin: "ABot will update its command helper in the existing sandbox and verify it. It may restart the private Linux VM when it is idle.",
  win32: "ABot will update its command helper in the existing WSL sandbox and verify it.",
  linux: "ABot will update its sandbox command helper and verify it. Linux may request administrator approval.",
};

function confirmationForHost(status, update) {
  if (status.platform === "linux" && status.windowsSandboxFromWsl === true) {
    if (update) return updateConfirmation.win32;
    return "This Runtime runs in WSL. ABot will prepare its private ABot-Sandbox distribution on Windows. ABot saves a private copy of Node.js for Windows from ABot Companion when available, or downloads and verifies a copy from nodejs.org. First-time setup may download a verified Ubuntu image and uses several gigabytes of disk space.";
  }
  return (update ? updateConfirmation : descriptions)[status.platform];
}

function checkedStatus(status) {
  if (!status || !Object.hasOwn(labels, status.state) || typeof status.message !== "string")
    throw new Error("Missing sandbox status");
  return status;
}

export function createSandboxHostControl(client, confirm = confirmDialog, {showAutoUpdate = false} = {}) {
  let root, status, action, lastAction, lastSnapshotAt, lastSnapshotKind, hasDirectResult = false, historical = false;
  let latestObservation, latestSnapshot, idleTarget;
  const retiredInstances = new Set();
  let attaching = false, preparing = false, uncertain = false, stage = "", error = "", progressError = "";
  let operation = "prepare";
  const hasSnapshot = typeof client?.getToolSandboxPreparation === "function";
  const preference = showAutoUpdate && client?.getToolSandboxAutoUpdate && client?.setToolSandboxAutoUpdate
    ? createSandboxAutoUpdateControl(client, confirm, () => observer.refresh({followUp: true})) : undefined;
  const isPending = () => preparing || uncertain || action?.kind === "prepare";
  const observer = createSandboxPreparationObserver({
    read: hasSnapshot ? () => client.getToolSandboxPreparation() : undefined,
    receive, unavailable, isPending,
    onVisit() { attaching = true; historical = Boolean(status); render(); void preference?.refresh(); },
  });

  function settle(result, kind, past = false) {
    status = result;
    lastAction = kind;
    historical = past;
    action = undefined;
    attaching = preparing = uncertain = false;
    error = stage = progressError = "";
    render();
    if (result?.state === "ready" && !past) preference?.installed();
  }

  function compareObservation(point) {
    if (!point || typeof point.instanceId !== "string" || !Number.isSafeInteger(point.revision) || point.revision < 0) return "legacy";
    if (retiredInstances.has(point.instanceId)) return "older";
    if (latestObservation && latestObservation.instanceId !== point.instanceId) {
      retiredInstances.add(latestObservation.instanceId);
      latestObservation = point;
      return "restarted";
    }
    if (latestObservation?.revision === point.revision) return "same";
    if (latestObservation && latestObservation.revision > point.revision) return "older";
    latestObservation = point;
    return "newer";
  }

  function settleDirect(reply, kind, token) {
    if (action !== token) return;
    const result = checkedStatus(reply?.status);
    const order = compareObservation(reply.observation);
    if (order === "older") {
      action = undefined;
      if (latestSnapshot) {
        hasDirectResult = false;
        receive(latestSnapshot.snapshot, latestSnapshot.observation);
      }
      return;
    }
    observer.invalidate();
    hasDirectResult = !result.busy;
    settle(result, kind);
  }

  function receive(snapshot, observation) {
    const firstSnapshot = attaching;
    attaching = false;
    const order = compareObservation(observation);
    if (order === "older") { render(); return; }
    if (order === "restarted") {
      if (isPending()) uncertain = true;
      action = status = lastAction = lastSnapshotKind = lastSnapshotAt = undefined;
      hasDirectResult = preparing = false;
    }
    if (order !== "legacy") latestSnapshot = {snapshot, observation};
    if (action?.kind === "check" || action?.kind === "confirm") return;
    idleTarget = snapshot?.state === "idle" && snapshot.windowsSandboxFromWsl === true
      ? {platform: "linux", windowsSandboxFromWsl: true} : undefined;
    progressError = "";
    if (snapshot?.state === "preparing" && typeof snapshot.message === "string") {
      preparing = true;
      operation = snapshot.operation === "update" ? "update" : "prepare";
      stage = snapshot.message;
      error = "";
    } else if ((snapshot?.state === "finished" || snapshot?.state === "checked") && Number.isFinite(snapshot.finishedAt)) {
      const result = checkedStatus(snapshot.status);
      const checked = snapshot.state === "checked";
      const unchanged = order === "same" || (order === "legacy" && snapshot.finishedAt === lastSnapshotAt && snapshot.state === lastSnapshotKind);
      const couldPrecedePost = !preparing && (checked || unchanged || lastSnapshotAt === undefined);
      lastSnapshotKind = snapshot.state;
      lastSnapshotAt = snapshot.finishedAt;
      if (action?.kind === "prepare" && couldPrecedePost) { render(); return; }
      if (uncertain && couldPrecedePost) {
        settle(undefined, undefined);
        error = operation === "update" ? uncertainUpdate : uncertainMessage;
      } else {
        const keepDirect = hasDirectResult && unchanged;
        const keepUnconfirmed = unchanged && Boolean(error);
        if (isPending() || (!keepDirect && !keepUnconfirmed)) {
          const completed = snapshot.operation === "update" ? "update" : "prepare";
          settle(result, checked ? "check" : completed, checked || firstSnapshot || !isPending());
          hasDirectResult = false;
        }
      }
    } else if (snapshot?.state === "idle") {
      lastSnapshotAt = null;
      lastSnapshotKind = undefined;
      if (!action && (preparing || uncertain)) {
        settle(undefined, undefined);
        error = operation === "update" ? uncertainUpdate : uncertainMessage;
      } else if (!action && (order === "restarted" || order === "newer")) {
        hasDirectResult = false;
        settle(undefined, undefined);
      }
    } else {
      throw new Error("Missing preparation snapshot");
    }
    render();
  }

  function unavailable() {
    attaching = false;
    if (action?.kind === "check" || action?.kind === "confirm") return;
    const progress = operation === "update" ? "update progress" : "setup progress";
    progressError = isPending() ? `Could not read ${progress}. Reconnecting…` : `Could not read ${progress}. Check this computer again.`;
    render();
  }

  function mount(element) {
    if (root === element) return;
    observer.mount(null);
    preference?.mount(null);
    if (action?.kind !== "prepare") action = undefined;
    root = element;
    if (!root || !client?.getToolSandboxHost || !client?.prepareToolSandboxHost) return;
    root.innerHTML = `<div class="tool-sandbox-device">
      <div class="tool-sandbox-status" role="status" aria-live="polite">
        <span class="tool-sandbox-device-label">This computer</span>
        <strong data-sandbox-state></strong><p data-sandbox-detail hidden></p>
      </div>
      <div class="tool-sandbox-actions">
        <button type="button" data-sandbox-prepare>Prepare sandbox</button>
        <a href="https://learn.microsoft.com/windows/wsl/install" target="_blank" rel="noopener noreferrer" data-sandbox-guide hidden>Install WSL 2</a>
        <button type="button" data-sandbox-check>Check setup</button>
      </div>
    </div>${preference && client.supportsToolSandboxAutoUpdate?.() !== false ? '<div data-sandbox-auto-update></div>' : ""}`;
    root.querySelector("[data-sandbox-check]").addEventListener("click", () => { if (element === root) void act("check"); });
    root.querySelector("[data-sandbox-prepare]").addEventListener("click", () => { if (element === root) void act("prepare"); });
    preference?.mount(root.querySelector("[data-sandbox-auto-update]"));
    observer.mount(root);
    if (preference && !hasSnapshot && !root.closest("[hidden]")) void preference.refresh();
    render();
  }

  function prepareTarget() {
    if (!status) return idleTarget;
    if (status.state === "setup_required" && !status.wslInstallGuide) return status;
  }

  function render() {
    if (!root) return;
    const state = root.querySelector("[data-sandbox-state]");
    if (!state) return;
    const detail = root.querySelector("[data-sandbox-detail]");
    const check = root.querySelector("[data-sandbox-check]");
    const prepare = root.querySelector("[data-sandbox-prepare]");
    const guide = root.querySelector("[data-sandbox-guide]");
    const busy = Boolean(action || attaching || isPending());
    const warning = progressError || error;
    const update = status?.updateAvailable === true;
    const updateIncomplete = status?.state === "setup_required" && lastAction === "update";
    const canPrepare = !warning && Boolean(prepareTarget()) &&
      (update ? typeof client.updateToolSandboxHost === "function" : !updateIncomplete);
    const incomplete = canPrepare && !update && lastAction === "prepare";
    let label = labels[status?.state] || "Not checked";
    if (updateIncomplete) label = "Update incomplete";
    else if (update) label = "Update available";
    else if (incomplete) label = historical ? "Last setup incomplete" : "Setup incomplete";
    else if (historical && lastAction === "check" && status) label += " at last check";
    else if (historical && status?.state === "ready") label = lastAction === "update" ? "Ready at last update" : "Last setup succeeded";
    if (warning) label = "Check needed";
    if (attaching) label = "Loading setup status…";
    if (isPending()) label = uncertain && !preparing ? "Confirming setup…" : "Preparing…";
    if (isPending() && operation === "update") label = uncertain && !preparing ? "Confirming update…" : "Updating…";
    if (action?.kind === "check") label = "Checking…";
    if (state.textContent !== label) state.textContent = label;
    state.dataset.state = action?.kind || (isPending() ? "prepare" : warning || incomplete || updateIncomplete ? "error" : status?.state || "unchecked");
    const message = warning || (isPending() ? stage || (operation === "update" ?
      "Updating the command helper in your existing sandbox." : "You can leave this page while setup runs.") :
      status && status.state !== "ready" ? status.message : "");
    if (detail.textContent !== message) detail.textContent = message;
    detail.hidden = !message;
    check.disabled = busy;
    check.textContent = status || warning ? "Check again" : "Check setup";
    prepare.disabled = busy || !canPrepare;
    prepare.textContent = update ? (updateIncomplete ? "Retry update" : "Update sandbox") : incomplete ? "Retry setup" : "Prepare sandbox";
    prepare.hidden = (!canPrepare && status?.state !== "unavailable") || isPending();
    guide.hidden = busy || !status?.wslInstallGuide;
    check.classList.toggle("tool-sandbox-primary", !canPrepare && guide.hidden);
    prepare.classList.add("tool-sandbox-primary");
  }

  function acceptsUserAction() {
    return root?.isConnected && !root.ownerDocument?.hidden && !root.closest("[hidden], [inert], fieldset:disabled");
  }

  async function act(kind) {
    if (action || attaching || isPending() || !acceptsUserAction()) return;
    const token = {kind: kind === "check" ? "check" : "confirm"};
    action = token;
    observer.invalidate();
    try {
      if (kind === "check") {
        error = progressError = "";
        render();
        settleDirect(await client.getToolSandboxHost(), "check", token);
        return;
      }
      const target = prepareTarget();
      if (error || progressError || !target) return;
      const update = target.updateAvailable === true;
      if ((update && typeof client.updateToolSandboxHost !== "function") || (!update && lastAction === "update")) return;
      const detail = confirmationForHost(target, update);
      if (!detail) throw new Error("Unsupported host");
      render();
      const approved = await confirm(detail, update ? {title: "Update the sandbox on this computer?", confirmLabel: "Update sandbox"} :
        {title: "Prepare this computer for sandboxed commands?", confirmLabel: "Prepare sandbox"});
      if (!approved || action !== token || !acceptsUserAction()) return;
      token.kind = "prepare";
      operation = update ? "update" : "prepare";
      error = stage = "";
      render();
      const request = update ? client.updateToolSandboxHost() : client.prepareToolSandboxHost();
      void observer.refresh();
      settleDirect(await request, update ? "update" : "prepare", token);
    } catch (failure) {
      if (action !== token) return;
      const lostPost = token.kind === "prepare";
      action = undefined;
      if (lostPost && operation === "update" && failure?.code === "local_request_required") {
        observer.invalidate();
        uncertain = preparing = false;
        error = "Refresh ABot on this computer, then choose Update sandbox again.";
        return;
      }
      status = undefined;
      error = "Could not check this computer. Open ABot locally and try again.";
      if (lostPost) error = operation === "update" ? uncertainUpdate : uncertainMessage;
      if (lostPost && hasSnapshot) {
        uncertain = true;
        void observer.refresh();
      }
    } finally {
      if (action === token) action = undefined;
      render();
    }
  }
  return { mount };
}
