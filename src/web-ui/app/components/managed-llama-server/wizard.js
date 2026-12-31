import { escapeAttribute as attr, escapeHtml as html } from "../../lib/text-format.js";
import { clearConnectionSecret } from "../runtime-setup/connection-form.js";
import { DEFAULT_LLAMACPP_BASE_URL } from "../runtime-setup/validation.js";
import { resetConnectionRoute, setManagedSetupContext } from "../runtime-setup/connection-state.js";
import { createManagedServerDialog } from "./dialog.js";
import { serverDescription } from "./rendering.js";

/** Connect the normal provider-save flow to a selected managed catalog model. */
export function createManagedServerSetup({ container, state, client, getEnvironmentId, isAvailable, isHostBusy, isForward, modelField, onReady, onUseOllama }) {
  const view = { mode: "manual", server: null, alias: "", ready: null, busy: "", error: "" };
  let generation = 0, environment = getEnvironmentId();
  const dialog = createManagedServerDialog({ client, getEnvironmentId, documentRoot: container.ownerDocument,
    onChange(server) { observe(server); mount(); },
    onUseOllama,
    onChooseChat(alias, revision) {
      if (!isAvailable() || view.mode !== "managed" || isHostBusy()) return;
      view.alias = alias;
      void refresh(true, revision);
    },
  });
  function invalidate() { view.ready = null; state.managedLlama = false; delete state.managedLlamaRevision; }
  function observe(server) {
    if (server?.phase !== "ready" || server.revision !== view.ready?.revision) invalidate();
    if (server?.revision !== view.server?.revision) view.alias = "";
    view.server = server;
  }
  function reset() {
    generation++; dialog.close(); invalidate();
    state.llamaMode = "manual";
    Object.assign(view, { mode: "manual", server: null, alias: "", busy: "", error: "" });
    environment = getEnvironmentId();
  }
  function sync() { if (environment !== getEnvironmentId()) reset(); }
  function blocked() {
    sync();
    if (!isAvailable() || view.mode !== "managed") return false;
    if (!state.managedLlama || !view.ready) return true;
    return state[modelField] !== view.ready.model || state.baseUrl !== view.ready.baseUrl || Number(state.contextWindowTokens) !== view.ready.contextWindowTokens;
  }
  function gate() {
    const needsSelection = blocked();
    for (const control of container.querySelectorAll("input, select, button")) {
      if (control.closest("[data-managed-llama-slot]")) continue;
      const locked = Boolean(view.busy) || (needsSelection && isForward(control));
      if (locked && !control.hasAttribute("data-managed-disabled")) {
        control.setAttribute("data-managed-disabled", control.disabled ? "true" : "false"); control.disabled = true; continue;
      }
      if (locked || !control.hasAttribute("data-managed-disabled")) continue;
      control.disabled = control.getAttribute("data-managed-disabled") === "true";
      control.removeAttribute("data-managed-disabled");
    }
  }
  function selectMode(mode) {
    if (mode === view.mode) return;
    generation++;
    invalidate();
    clearConnectionSecret(container);
    if (state.llamaMode !== mode) resetConnectionRoute(state);
    state.llamaMode = mode;
    state[modelField] = "";
    state.baseUrl = DEFAULT_LLAMACPP_BASE_URL;
    state.contextWindowFeedback = null;
    setManagedSetupContext(state, state.defaultContextWindowTokens);
    if (modelField === "model" && !state.profileEdited) state.profileId = "";
    Object.assign(view, { mode, alias: "", busy: "", error: "" });
    dialog.close();
    if (mode === "managed") void refresh();
    else mount();
  }
  function markup() {
    const choice = `<label class="runtime-setup-field"><span>llama.cpp connection</span><select data-managed-llama-field="mode"${view.busy ? " disabled" : ""}><option value="manual"${view.mode === "manual" ? " selected" : ""}>Existing server (manual)</option><option value="managed"${view.mode === "managed" ? " selected" : ""}>ABot-managed server</option></select></label>`;
    if (view.mode !== "managed") return choice;
    const models = view.server?.settings?.models || [];
    const manageLabel = view.server?.configured ? "Manage local server" : "Set up local server";
    const running = view.server?.phase === "ready";
    const summary = view.server?.settings?.startup === "with-abot" ? "Starts with ABot" : "Manual start";
    const select = `<label class="runtime-setup-field"><span>Chat model</span><select data-managed-llama-field="alias"${view.busy ? " disabled" : ""}><option value="">Choose a configured model</option>${models.map(model => `<option value="${attr(model.alias)}"${view.alias === model.alias ? " selected" : ""}>${html(model.alias)}</option>`).join("")}</select></label>
      <button type="button" class="runtime-setup-inline-action" data-managed-llama-action="use"${view.busy || !running || !view.alias ? " disabled" : ""}>Use selected model</button>`;
    return choice + `<div class="managed-llama-status">
      <p class="runtime-setup-feedback" role="status">${html(serverDescription(view.server))}</p>
      <div class="managed-llama-action-group">
        <button type="button" class="runtime-setup-inline-action" data-managed-llama-action="manage"${view.busy ? " disabled" : ""}>${manageLabel}</button>
        <button type="button" class="runtime-setup-inline-action" data-managed-llama-action="refresh"${view.busy ? " disabled" : ""}>Refresh status</button>
      </div>
      ${models.length && !view.ready ? select : ""}
      ${view.ready ? `<div class="managed-llama-summary" role="status"><strong>${html(view.ready.model)}</strong> · ${summary} · ${view.ready.contextWindowTokens} context tokens<p>Model selected. Continue to save the connection.</p></div>` : ""}
      ${view.error ? `<p class="runtime-setup-feedback error" role="alert">${html(view.error)}</p>` : ""}
    </div>`;
  }
  function mount() {
    sync();
    const slot = container.querySelector("[data-managed-llama-slot]");
    const available = slot && isAvailable();
    if (available && state.step === 1 && state.llamaMode === "managed" && view.mode !== "managed") {
      selectMode("managed");
      return;
    }
    if (slot) slot.hidden = !available;
    if (available) slot.innerHTML = markup();
    const manual = container.querySelector("[data-local-manual]");
    if (manual) manual.hidden = manual.disabled = Boolean(available && view.mode === "managed");
    gate();
  }
  async function refresh(use = false, expectedRevision = view.server?.revision) {
    const revision = ++generation, env = getEnvironmentId();
    const alias = view.alias;
    view.busy = "refresh"; view.error = ""; mount();
    try {
      const payload = await client.getManagedLlamaServer(env);
      if (revision !== generation || env !== getEnvironmentId() || view.mode !== "managed") return;
      observe(payload.server);
      if (!use) return;
      if (expectedRevision !== payload.server?.revision) {
        view.alias = "";
        view.error = "The server settings changed. Choose a model again.";
        return;
      }
      const model = payload.server?.settings?.models?.find(model => model.alias === alias);
      if (payload.server?.phase !== "ready" || !model || !payload.server.revision) throw new Error("not_ready");
      view.alias = model.alias;
      view.ready = { managedLlama: true, model: model.alias, baseUrl: "http://127.0.0.1:" + payload.server.settings.port,
        contextWindowTokens: model.contextTokens, revision: payload.server.revision };
      Object.assign(state, { managedLlama: true, managedLlamaRevision: view.ready.revision, [modelField]: model.alias,
        baseUrl: view.ready.baseUrl });
      setManagedSetupContext(state, view.ready.contextWindowTokens);
      onReady(view.ready);
    } catch {
      if (revision === generation) {
        invalidate();
        view.error = "Check the local server, then refresh its status before selecting a model.";
      }
    }
    finally { if (revision === generation && env === getEnvironmentId()) { view.busy = ""; mount(); } }
  }
  function change(event) {
    const field = event.target.dataset?.managedLlamaField;
    if (!field) return false;
    if (!isAvailable() || isHostBusy()) return true;
    invalidate();
    if (field === "mode") selectMode(event.target.value);
    if (field === "alias") { view.alias = event.target.value; view.error = ""; mount(); }
    return true;
  }
  function click(event) {
    const action = event.target.closest?.("[data-managed-llama-action]")?.dataset.managedLlamaAction;
    if (!action) return false;
    event.preventDefault();
    if (!isAvailable() || isHostBusy() || view.busy) return true;
    if (action === "manage") {
      const hasOllama = modelField === "model" || state.providers?.some(provider => provider.id === "ollama");
      void dialog.open({ allowOllama: hasOllama });
    }
    if (action === "refresh") void refresh();
    if (action === "use") void refresh(true);
    return true;
  }
  return { binding: { get state() { sync(); return view; }, isBusy: () => Boolean(view.busy) }, invalidate, reset, blocked, gate, mount, change, click };
}
