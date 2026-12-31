import { escapeAttribute as attr, escapeHtml as html } from "../../lib/text-format.js";
import { canInstallEngine, engineInstallLabel, hasEngineUpdate, renderEngineUpdate } from "./engine-update.js";
import { renderLibrary } from "./model-library.js";

export const defaultServerSettings = () => ({ startup: "manual", port: 8080, sleepIdleSeconds: 60,
  maxLoadedModels: 2, models: [], embedding: null });
export function serverDescription(server) {
  if (!server) return "Checking local server…";
  if (server.supported === false) return "Managed installation is unavailable on this computer.";
  if (server.errorCode) return "Needs attention · " + server.errorCode.replaceAll("_", " ");
  if (!server.configured) return "Set up local models without a terminal";
  const sleeping = (server.models || []).filter(model => model.state === "sleeping").length;
  const count = server.settings.models.length;
  return [server.phase === "ready" ? "Running" : server.phase.replaceAll("_", " "),
    count + (count === 1 ? " chat model" : " chat models"), sleeping ? sleeping + " sleeping" : "",
    server.settings.embedding ? "Embeddings configured" : ""].filter(Boolean).join(" · ");
}
function action(name, label, blocked, primary = false, hidden = false) {
  return `<button type="button" class="runtime-setup-inline-action${primary ? " llama-server-primary" : ""}" data-llama-action="${name}"${blocked ? " disabled" : ""}${hidden ? " hidden" : ""}>${html(label)}</button>`;
}
function input(key, label, value, type = "text", extra = "") {
  return `<label class="runtime-setup-field"><span>${html(label)}</span><input data-llama-field="${key}" type="${type}" value="${attr(value)}" ${extra} autocomplete="off" spellcheck="false"></label>`;
}
function modelRow(model, index, cpuOnly) {
  const prefix = index === "embedding" ? "embedding" : "model:" + index;
  return `<article class="llama-server-model"><header><strong>${html(model.alias)}</strong><button type="button" class="runtime-setup-inline-action" data-llama-action="remove" data-index="${index}" aria-label="Remove ${attr(model.alias)}">Remove</button></header>
    <details data-llama-section="${prefix}:${attr(model.alias)}"><summary>Model settings and file</summary>
    <p class="runtime-setup-feedback">${html(model.modelPath)}</p><div class="llama-server-fields">
    ${input(prefix + ":contextTokens", "Context per request (tokens)", model.contextTokens, "number", 'min="512" max="131072"')}
    ${input(prefix + ":gpuLayers", "GPU layers", model.gpuLayers, "text", cpuOnly ? 'disabled title="This installation is CPU only"' : 'placeholder="auto or a number"')}
    ${index === "embedding" ? "" : input(prefix + ":parallelSlots", "Parallel slots", model.parallelSlots ?? 1, "number", 'min="1" max="8" step="1" required')}
    ${index === "embedding" ? input("embedding:port", "Embedding port", model.port, "number", 'min="1024" max="65535"') + input("embedding:batchTokens", "Embedding batch tokens", model.batchTokens, "number", 'min="1"') : ""}
    </div>${model.templatePath ? `<p class="runtime-setup-feedback">Custom template · ${html(model.templatePath)}</p>` : ""}
    ${index === "embedding" ? "" : '<p class="runtime-setup-feedback">Each extra parallel request uses memory for a full context window.</p>'}</details></article>`;
}
function renderEngineInstall(server, busy) {
  if (!server?.supported) return "";
  const release = server.release;
  const updating = hasEngineUpdate(server, release);
  if (server.installation === "installed" && !updating) {
    const installed = server.installedRelease?.tag || release?.tag;
    return installed ? `<p class="runtime-setup-feedback">Installed engine · llama.cpp ${html(installed)}</p>` : "";
  }
  const message = updating ? renderEngineUpdate(server, release)
    : '<p class="runtime-setup-feedback">ABot downloads only the llama.cpp engine. Your models stay in place.</p>';
  const details = release ? `<details data-llama-section="download"><summary>Engine download · ${html(release.tag)} · ${Math.ceil(release.size / 1_000_000)} MB</summary><p>${html(release.name)} · ${html(release.size)} bytes</p></details>` : "";
  const blocked = busy || !canInstallEngine(server, release);
  return `<div class="llama-engine-setup">${message}${details}${action("install", engineInstallLabel(server, release, busy), blocked, true)}</div>`;
}

function renderModelSources(state, locked) {
  if (state.server?.ownsProcess) return "";
  const form = state.candidate;
  return `<div class="llama-server-add">
    <div class="llama-discover"><div><strong>Models installed by Ollama</strong>
    <p class="runtime-setup-feedback">Read local metadata only. No download.</p></div>
    ${action("discover", state.discoveryComplete ? "Search again" : "Find local models", locked, !state.draft.models.length)}</div>
    ${renderLibrary(state)}
    ${state.allowOllama && state.discoveryComplete && (!state.candidates.length || state.skipped.length)
      ? action("ollama", "Connect to Ollama instead", locked) : ""}
    <details data-llama-section="models"><summary>Use a GGUF file</summary>
      <p class="runtime-setup-feedback">Choose a file accessible on the computer running ABot.</p>
      ${input("candidate:modelPath", "Absolute GGUF path", form.modelPath)}
      ${input("candidate:alias", "Model name", form.alias)}
      <details data-llama-section="advanced"><summary>Advanced model files</summary>${input("candidate:templatePath", "Custom Jinja template path (optional)", form.templatePath)}${input("candidate:projectorPath", "Vision projector path (optional)", form.projectorPath)}</details>
      ${action("inspect-model", "Check and add GGUF", locked || !form.modelPath || !form.alias)}
    </details></div>`;
}

function renderServerOptions(settings) {
  return `<label class="runtime-setup-field"><span>When to start</span><select data-llama-field="startup"><option value="manual"${settings.startup === "manual" ? " selected" : ""}>Start manually</option><option value="with-abot"${settings.startup === "with-abot" ? " selected" : ""}>Start with ABot</option></select></label>
    <details data-llama-section="server"><summary>Advanced server settings</summary><div class="llama-server-fields">
      ${input("port", "Chat server port", settings.port, "number", 'min="1024" max="65535"')}
      ${input("sleepIdleSeconds", "Sleep after idle (seconds)", settings.sleepIdleSeconds, "number", 'min="-1" max="86400"')}
      ${input("maxLoadedModels", "Maximum loaded chat models", settings.maxLoadedModels, "number", 'min="1" max="8"')}
    </div><p class="runtime-setup-feedback">Sleep frees memory until the next request. Use −1 to disable sleep. Stop keeps the server off until you start it, or until the next ABot launch if “Start with ABot” is selected.</p></details>`;
}
function nextStep(state) {
  const server = state.server;
  if (state.error) return state.dirty ? "Unsaved settings. " + state.error : state.error;
  if (state.busy === "install") return "Installing the llama.cpp engine…";
  if (state.busy === "start") return "Starting the server…";
  if (state.busy === "save") return "Checking model files and saving settings…";
  if (state.busy === "inspect-model") return "Checking the GGUF file…";
  if (state.busy === "stop") return "Stopping the server…";
  if (state.busy || server?.busy) return "";
  if (!server?.supported) return "";
  if (server.legacyOwnsProcess) return "Stop the earlier engine before changing the server.";
  if (server.ownsProcess && state.chooseChat && server.phase === "ready" && !state.dirty)
    return state.chatAlias ? "Ready to use " + state.chatAlias + " for chat." : "Choose a chat model to continue.";
  if (server.ownsProcess) return "Stop the server to change its settings.";
  if (!state.draft.models.length) return "Add at least one chat model to continue.";
  if (server.installation !== "installed") return "Install the engine before saving your selection.";
  if (state.dirty) return "Unsaved settings. Save before starting the server.";
  return "Settings saved. Start the server to use your models.";
}

export function renderServerActions(state) {
  const { server, draft, dirty } = state;
  const busy = state.busy || server?.busy;
  const running = server?.ownsProcess;
  const blocked = busy || running || !server?.supported || server.legacyOwnsProcess;
  const stop = running || server?.busy || ["start", "install"].includes(state.busy);
  const installed = server?.installation === "installed";
  const showUse = state.chooseChat && server?.phase === "ready" && running && !dirty;
  return `<p class="runtime-setup-feedback${state.error ? " error" : ""}" role="${state.error ? "alert" : "status"}">${html(nextStep(state))}</p>
    <div class="llama-server-actions">
      ${action("refresh", "Refresh status", busy)}
      ${action("discard", "Discard draft and reload", busy || !dirty, false, !dirty)}
      ${action("save", "Save settings", blocked || !dirty || !draft.models.length || !installed, true, !dirty || running || !installed)}
      ${action("start", "Start server", blocked || !server?.configured || dirty || !installed, true, running || dirty || !server?.configured || !installed)}
      ${action("stop", busy ? "Cancel / stop" : "Stop server", state.busy === "stop" || !stop, false, !stop)}
      ${showUse ? action("use", "Use for chat", busy || !state.chatAlias, true) : ""}
    </div>`;
}

function renderChatChoice(state) {
  if (!state.chooseChat || state.server?.phase !== "ready" || state.dirty) return "";
  const options = state.draft.models.map(({alias}) => `<option value="${attr(alias)}"${state.chatAlias === alias ? " selected" : ""}>${html(alias)}</option>`);
  return `<label class="runtime-setup-field"><span>Use in the chat setup</span><select data-llama-field="chatAlias"><option value="">Choose a chat model</option>${options.join("")}</select></label>`;
}
export function renderServerDialog(state) {
  const { server, draft } = state;
  const busy = state.busy || server?.busy;
  const locked = busy || server?.ownsProcess || !server?.supported;
  const installNext = draft.models.length && server?.installation !== "installed";
  const heading = draft.models.length ? "Chat models" : "Choose a local model";
  return `<section class="runtime-setup-panel model-setup-panel llama-server-panel" aria-labelledby="llama-server-title">
    <header class="llama-server-heading"><div><h2 id="llama-server-title">ABot-managed llama.cpp</h2>
      <p class="runtime-setup-feedback" role="status">${html(serverDescription(server))}</p></div>
      <button type="button" data-llama-action="close" aria-label="Close local server settings">×</button></header>
    <div class="runtime-setup-content">
    ${server?.legacyOwnsProcess ? '<p class="runtime-setup-feedback">The earlier single-model engine is still running.</p>' + action("stop-legacy", "Stop earlier managed engine", busy) : ""}
    ${state.chatProfile ? `<p class="runtime-setup-feedback">Selected in chat · <strong>${html(state.chatProfile)}</strong><br>Only ABot’s own server is managed here. External llama.cpp connections work independently.</p>` : ""}
    ${renderChatChoice(state)}
    ${installNext ? renderEngineInstall(server, busy) : ""}
    <fieldset class="llama-server-settings"${locked ? " disabled" : ""}><legend>${heading}</legend>
      ${draft.models.map((model, index) => modelRow(model, index, server?.cpuOnly)).join("")}
      ${draft.embedding ? `<h3>Embedding server</h3>${modelRow(draft.embedding, "embedding", server?.cpuOnly)}` : ""}
      ${renderModelSources(state, locked)}
    </fieldset>
    ${installNext ? "" : renderEngineInstall(server, busy)}
    <fieldset class="llama-server-settings"${locked ? " disabled" : ""}><legend>Server settings</legend>${renderServerOptions(draft)}</fieldset>
    <p class="runtime-setup-feedback">Closing this window keeps the server running. Quitting ABot stops it and its models.</p>
    </div><footer class="llama-server-footer">${renderServerActions(state)}</footer></section>`;
}
