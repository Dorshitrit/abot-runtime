// Keep one in-memory preview per mounted tile. Only local status can reveal it
// after navigation. A pending read may finish while the tile is hidden.
const previewInterval = 5 * 60_000;
const statusInterval = 15_000;

export function lostAccountAccess(error) {
  return [400, 401, 403, 409, 503].includes(error.status);
}

export function createAccountPreview({ api, wizard, empty, load, apply, display, clearDetail, channel }) {
  let state = empty();
  let environment, active = false, visible = false, verified = false, disconnecting = false;
  let statusRequest, previewRequest, timer, nextPreviewAt = 0, statusFailure;

  function paint() {
    if (!active || !visible) return display(null);
    if (!verified) return display(statusFailure || null);
    display(state.available ? state : null);
  }

  function clearAccount() {
    previewRequest?.abort();
    previewRequest = undefined;
    clearDetail?.(state);
    nextPreviewAt = 0;
    statusFailure = undefined;
    state = empty();
    verified = false;
  }

  function stopStatus() {
    clearTimeout(timer);
    statusRequest?.abort();
  }

  function invalidate() {
    stopStatus();
    clearAccount();
    paint();
  }

  function discardDeniedContent(error) {
    // The local grant can still exist after Google rejects a read. Discard
    // content immediately but retain the attempt deadline for this identity.
    const { available, connected, identity, setupUrl } = state;
    const deadline = nextPreviewAt;
    const wasVerified = verified;
    clearAccount();
    Object.assign(state, { available, connected, identity, setupUrl, error: error.message, retryAt: deadline });
    nextPreviewAt = deadline;
    verified = wasVerified;
    paint();
    if (error.status === 409) void refresh();
  }

  async function readPreview() {
    if (!state.identity || previewRequest) return;
    if (Date.now() < nextPreviewAt) return;
    const request = new AbortController();
    previewRequest = request;
    nextPreviewAt = Date.now() + previewInterval;
    state.busy = true;
    state.error = "";
    state.retryAt = 0;
    paint();
    try {
      const data = await load(state.identity, request.signal);
      if (!request.signal.aborted) apply(state, data);
    } catch (error) {
      if (request.signal.aborted) return;
      if (lostAccountAccess(error)) discardDeniedContent(error);
      else { state.error = error.message; state.retryAt = nextPreviewAt; }
    } finally {
      if (previewRequest === request) {
        previewRequest = undefined;
        state.busy = false;
      }
      paint();
    }
  }

  async function refresh() {
    if (!active || !visible || disconnecting) return;
    stopStatus();
    const request = new AbortController();
    statusRequest = request;
    try {
      const status = await api.status(request.signal);
      if (request.signal.aborted) return;
      const identity = status.available && status.connected ? status.identity || "" : "";
      if (state.identity !== identity || !status.available) clearAccount();
      Object.assign(state, { available: status.available === true, connected: Boolean(identity), identity,
        setupUrl: status.setupUrl || "" });
      statusFailure = undefined;
      verified = true;
      if (!state.available) wizard.close();
      paint();
      void readPreview();
    } catch (error) {
      if (request.signal.aborted) return;
      const report = state.available && !lostAccountAccess(error) && error.status !== 404;
      if (!report) { clearAccount(); wizard.close(); }
      else clearDetail?.(state);
      verified = false;
      // Local status is unknown. Keep transient failures separate from the
      // retained rows so an unverified identity cannot reach either layout.
      statusFailure = report ? { ...empty(), available: true, error: error.message } : undefined;
      paint();
    } finally {
      if (!request.signal.aborted) timer = setTimeout(refresh, statusInterval);
    }
  }

  function retry() {
    if (!state.retryAt) state.error = "";
    return refresh();
  }

  async function disconnect() {
    if (!verified || !state.identity || disconnecting) return;
    const identity = state.identity, scope = environment;
    disconnecting = true;
    invalidate();
    wizard.close();
    let failure;
    try { await api.disconnect(identity); channel?.postMessage("changed"); }
    catch (error) { failure = error.message; }
    finally { disconnecting = false; }
    await refresh();
    if (failure && scope === environment && state.identity === identity) { state.error = failure; paint(); }
  }

  function update(next) {
    if (active === next.active && visible === next.visible && environment === next.environment) return;
    stopStatus();
    if (!next.active || environment !== next.environment) wizard.close();
    if (environment !== next.environment) clearAccount();
    else clearDetail?.(state);
    ({ active, visible, environment } = next);
    verified = false;
    statusFailure = undefined;
    wizard.setVisible(visible);
    paint();
    void refresh();
  }

  function accountChanged() {
    invalidate();
    void refresh();
  }
  channel?.addEventListener("message", event => {
    if (event.data === "changed") accountChanged();
  });
  function connected() {
    channel?.postMessage("changed");
    accountChanged();
  }
  // An external user action can make a previously blocked preview available immediately.
  function recheck() {
    nextPreviewAt = 0;
    return refresh();
  }
  return { retry, recheck, update, paint, disconnect, connected, discardDeniedContent };
}

export function accountChangeChannel(doc, plugin) {
  const Channel = doc.defaultView?.BroadcastChannel;
  try { return Channel ? new Channel("abot-home-account-" + plugin) : undefined; }
  catch { return undefined; } // Status still verifies the grant if the browser disables cross-tab messages.
}

export function retryTime(timestamp) {
  return "Automatic refresh after " + new Date(timestamp).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) + ".";
}
