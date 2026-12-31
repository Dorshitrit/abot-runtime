const phases = {
  ready: ["Running", "success"], starting: ["Starting", "active"],
  stopping: ["Stopping", "active"], stopped: ["Stopped", "neutral"],
  idle: ["Stopped", "neutral"], installing: ["Installing", "active"],
  restoring: ["Checking", "active"], saving: ["Saving", "active"],
};

function modelSummary(server, count) {
  const sleeping = (server.models || []).filter(model => model.state === "sleeping").length;
  return [
    count + (count === 1 ? " chat model" : " chat models"),
    sleeping ? sleeping + " sleeping" : "",
    server.settings?.embedding ? "Embeddings configured" : "",
  ].filter(Boolean).join(" · ");
}

/** Preserve lifecycle meaning instead of inferring color from description text. */
export function managedServerHomeStatus(server, unavailable = false, localOnly = false) {
  if (unavailable) return {
    status: "Status unavailable", tone: "attention", disabled: localOnly,
    detail: localOnly ? "Manage this server from the computer running ABot." : "Could not check the local server. Open to refresh its status.",
  };
  if (!server) return { status: "Checking", tone: "neutral", detail: "Checking local server…", disabled: true };
  if (server.supported === false) return {
    status: "Unavailable", tone: "neutral", disabled: true,
    detail: "Managed installation is unavailable on this computer.",
  };
  if (server.errorCode || server.phase === "error") return {
    status: "Needs attention", tone: "failed",
    detail: server.errorCode ? server.errorCode.replaceAll("_", " ") : "Open to check the local server.",
  };
  if (!server.configured && !server.busy) return {
    status: "Optional", tone: "neutral", actionLabel: "Set up",
    detail: "Run models with ABot’s own server. External llama.cpp connections work independently.",
  };
  const [status, tone] = phases[server.phase] || ["Status unavailable", "neutral"];
  const count = server.settings?.models?.length || 0;
  const hint = count + (count === 1 ? " model" : " models");
  return { status, tone, hint, detail: modelSummary(server, count), actionLabel: server.configured ? "Manage" : "Set up" };
}
