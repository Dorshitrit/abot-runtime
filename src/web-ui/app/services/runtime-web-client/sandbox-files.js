const route = "/chat/sandbox-files";
const actions = ["previewUrl", "downloadUrl", "patchUrl", "applyUrl", "discardUrl", "revealUrl"];
const states = new Set(["temporary", "pending", "applied", "patch-only", "unavailable"]);
const operations = new Set(["created", "modified", "deleted"]);
const query = ({ environmentId, sessionId, requestId }) =>
  new URLSearchParams({ environment: environmentId, sessionId, requestId });

/** Only the local shell can read file proposals or confirm a scoped mutation. */
export function createSandboxFileRequests({ requestApi, resolveApiPath, origin, fetchImpl, getConfig }) {
  function urlForScope(value, scope) {
    if (typeof value !== "string" || !value.startsWith("/")) throw new Error("Invalid file action.");
    const url = new URL(value, origin);
    if (url.origin !== new URL(origin).origin || url.pathname !== resolveApiPath(route) || url.hash)
      throw new Error("Invalid file action.");
    for (const [key, expected] of query(scope))
      if (url.searchParams.get(key) !== expected) throw new Error("Invalid file scope.");
    return url;
  }

  function options(signal) {
    const shell = globalThis.document?.querySelector('meta[name="abot-review-shell"]')?.content;
    return { headers: shell ? { "x-abot-review-shell": shell } : {}, cache: "no-store", redirect: "error", signal };
  }

  async function loadCommandResults({ environmentId, sessionId, requestId, generation }, signal) {
    if (getConfig?.()?.backend !== "runtime") return [];
    if (!environmentId || !requestId || !generation || !sessionId || sessionId === "." || sessionId === "..") return [];
    const query = new URLSearchParams({ environment: environmentId, requestId, generation });
    const path = `/chat/sessions/${encodeURIComponent(sessionId)}/command-results?${query}`;
    const url = new URL(resolveApiPath(path), origin);
    if (url.origin !== new URL(origin).origin || !["http:", "https:"].includes(url.protocol)) return [];
    const request = options(signal);
    if (!request.headers["x-abot-review-shell"]) return [];
    const payload = await requestApi(path, { ...request, mode: "same-origin" });
    if (payload?.ok !== true || !Array.isArray(payload.results)) throw new Error("Invalid command results.");
    return payload.results;
  }

  async function listSandboxFiles(scope, signal) {
    const payload = await requestApi(route + "?" + query(scope), options(signal));
    if (!Array.isArray(payload?.files)) throw new Error("Invalid file list.");
    return payload.files.map(file => {
      if (!file || typeof file.path !== "string" || !file.path || !states.has(file.state) || !operations.has(file.operation))
        throw new Error("Invalid file summary.");
      for (const key of actions) if (file[key]) urlForScope(file[key], scope);
      return file;
    });
  }

  async function readSandboxFile(scope, url, signal) {
    const result = await requestApi(route + urlForScope(url, scope).search, options(signal));
    if (typeof result?.content !== "string") throw new Error("Invalid file preview.");
    return result;
  }

  async function downloadSandboxFile(scope, url, signal) {
    const address = urlForScope(url, scope);
    const response = await fetchImpl(address.pathname + address.search, options(signal));
    if (response.status === 403 && response.headers.get("content-type")?.includes("application/json")) {
      const error = await response.json();
      if (error?.error === "sandbox_file_shell_refresh_required")
        throw Object.assign(new Error("Reopen this chat to reconnect to its files."), {code: error.error});
    }
    if (!response.ok || !/^attachment\b/i.test(response.headers.get("content-disposition") || ""))
      throw new Error("The file is unavailable. Refresh its actions and try again.");
    return response.blob();
  }
  return { loadCommandResults, listSandboxFiles, readSandboxFile, downloadSandboxFile };
}
