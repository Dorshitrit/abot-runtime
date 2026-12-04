export function createGmailTransport(getApiBase, location, fetchImpl = fetch) {
  const { request, ...account } = createGoogleHomeTransport({ getApiBase, location, fetchImpl, plugin: "gmail", label: "Gmail" });
  return { ...account,
    inbox: (identity, signal) => request("inbox", { signal, query: { identity } }),
    thread: (identity, { threadId, id }, signal) => request("thread", { signal, body: { identity, threadId, messageId: id } }),
  };
}

export function createGoogleHomeTransport({ getApiBase, location, fetchImpl = fetch, plugin, label }) {
  async function request(action, { query, body, signal } = {}) {
    const base = new URL(getApiBase(), location.origin);
    if (base.origin !== location.origin) throw new Error(`Open ${label} on the computer running ABot.`);
    const url = new URL(base.origin);
    url.pathname = base.pathname.replace(/\/$/, "") + "/runtime/" + plugin + "/" + action;
    url.search = new URLSearchParams(query || {}).toString();
    // A pending approval must still be cancelled when pagehide unloads the wizard.
    const options = { signal, keepalive: action === "cancel", cache: "no-store", credentials: "same-origin", redirect: "error", mode: "same-origin" };
    if (body) Object.assign(options, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const response = await fetchImpl(url, options);
    const payload = await response.json();
    if (!response.ok || payload.ok !== true) {
      const error = new Error(typeof payload.message === "string" ? payload.message : label + " is unavailable.");
      error.status = response.status;
      error.code = payload.error;
      throw error;
    }
    return payload;
  }
  return {
    request,
    status: (signal, attemptId) => request("status", { signal, query: attemptId ? { attemptId } : undefined }),
    connect: client => request("connect", { body: { client } }),
    cancel: attemptId => request("cancel", { body: { attemptId } }),
    disconnect: identity => request("disconnect", { body: { identity } }),
  };
}
