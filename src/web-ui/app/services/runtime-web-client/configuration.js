import { createPluginConfigurationRequests } from "./plugin-configuration.js";
import { createManagedLlamaRequests } from "./managed-llama.js";
/** Configuration transport; credentials are sent once and never retained here. */
export function createConfigurationRequests({ requestApi, environmentQuery, getConfig }) {
  const scoped = (path, environmentId) =>
    path + "?environment=" + environmentQuery(environmentId);
  function sandboxSettingsRequest(action, options) {
    const shell = globalThis.document?.querySelector('meta[name="abot-review-shell"]')?.content;
    if (!shell) throw Object.assign(new Error("Refresh ABot on this computer to access sandbox settings."), {code: "local_request_required"});
    return requestApi("/runtime/tool-sandbox/" + action, {...options, mode: "same-origin", redirect: "error",
      headers: {"x-abot-review-shell": shell}});
  }
  return {
    ...createPluginConfigurationRequests({ requestApi, environmentQuery }),
    ...createManagedLlamaRequests({ requestApi, environmentQuery }),
    getToolSandboxHome(environmentId) { return requestApi(scoped("/runtime/tool-sandbox/home", environmentId)); },
    getToolSandboxPreparation() { return requestApi("/runtime/tool-sandbox/preparation"); },
    getToolSandboxHost() { return requestApi("/runtime/tool-sandbox/status"); },
    prepareToolSandboxHost() {
      return requestApi("/runtime/tool-sandbox/setup", { method: "POST", body: JSON.stringify({ confirmed: true }) });
    },
    updateToolSandboxHost() {
      return sandboxSettingsRequest("update", {method: "POST", body: JSON.stringify({confirmed: true})});
    },
    supportsToolSandboxAutoUpdate: () => getConfig?.()?.backend === "runtime",
    getToolSandboxAutoUpdate: () => sandboxSettingsRequest("auto-update", {method: "GET", cache: "no-store"}),
    setToolSandboxAutoUpdate: (enabled) => sandboxSettingsRequest("auto-update", {method: "PUT", body: JSON.stringify({confirmed: true, enabled})}),
    getSocketConnection(environmentId) {
      return requestApi(scoped("/socket-connection", environmentId));
    },
    getSocketPhoneAuthority(environmentId) {
      return requestApi(scoped("/socket-connection/phone", environmentId));
    },
    changeSocketPhoneAuthority(action, expectedRevision, environmentId) {
      if (!["invite", "revoke"].includes(action)) throw new Error("Unknown phone access action");
      return requestApi(scoped("/socket-connection/phone/" + action, environmentId), {
        method: "POST", body: JSON.stringify({ expectedRevision }),
      });
    },
    previewSocketConnection(bundle, environmentId) {
      return requestApi(scoped("/socket-connection/preview", environmentId), {
        method: "POST", body: JSON.stringify({ bundle }),
      });
    },
    changeSocketConnection(action, input, environmentId) {
      if (!["connect", "pause", "resume", "forget"].includes(action)) throw new Error("Unknown Socket action");
      return requestApi(scoped("/socket-connection/" + action, environmentId), {
        method: "POST", body: JSON.stringify(input),
      });
    },
    inspectModelConnection(input, environmentId) {
      return requestApi(scoped("/runtime/setup/connection", environmentId), {
        method: "POST", body: JSON.stringify(input),
      });
    },
    getRuntimeSetup(environmentId) {
      return requestApi(scoped("/runtime/setup", environmentId));
    },
    saveRuntimeSetup(input, environmentId) {
      return requestApi(scoped("/runtime/setup", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    saveRuntimeSetupEmbedding(input, environmentId) {
      return requestApi(scoped("/runtime/setup/embedding", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    loadModelSetup(environmentId) {
      return requestApi(scoped("/runtime/config/models/setup", environmentId));
    },
    addRuntimeModel(input, environmentId) {
      return requestApi(scoped("/runtime/config/models", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    removeRuntimeModel(input, environmentId) {
      return requestApi(scoped("/runtime/config/models", environmentId), {
        method: "DELETE",
        body: JSON.stringify(input),
      });
    },
    updateRuntimeProvider(input, environmentId) {
      return requestApi(scoped("/runtime/config/providers", environmentId), {
        method: "PUT",
        body: JSON.stringify(input),
      });
    },
    removeRuntimeProvider(input, environmentId) {
      return requestApi(scoped("/runtime/config/providers", environmentId), {
        method: "DELETE",
        body: JSON.stringify(input),
      });
    },
    getRuntimePlugins(environmentId) {
      return requestApi(scoped("/runtime/plugins", environmentId));
    },
    setRuntimePlugin(input, environmentId, setupRevision) {
      return requestApi(scoped("/runtime/plugins", environmentId), {
        method: "PUT",
        body: JSON.stringify(input),
        ...(setupRevision ? { headers: { "x-abot-setup-revision": setupRevision } } : {}),
      });
    },
    inspectRuntimePlugin(input, environmentId) {
      return requestApi(scoped("/runtime/plugins/inspect", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    installRuntimePlugin(input, environmentId) {
      return requestApi(scoped("/runtime/plugins/install", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    checkPluginUpdates(input, environmentId) {
      return requestApi(scoped("/runtime/plugins/updates/check", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    reviewPluginUpdate(input, environmentId) {
      return requestApi(scoped("/runtime/plugins/updates/review", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    applyPluginUpdate(input, environmentId) {
      return requestApi(scoped("/runtime/plugins/updates/apply", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    removeRuntimePlugin(input, environmentId) {
      return requestApi(scoped("/runtime/plugins/remove", environmentId), {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    applyRuntimeConfiguration(environmentId) {
      return requestApi(scoped("/runtime/config/apply", environmentId), {
        method: "POST",
        body: JSON.stringify({}),
      });
    },
  };
}
