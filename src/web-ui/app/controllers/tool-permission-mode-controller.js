import { escapeAttribute, escapeHtml } from "../lib/text-format.js";
import {
  normalizeToolPermissionMode,
  supportsFullPlus,
  TOOL_PERMISSION_MODES,
  toolPermissionModeMeta,
  toolPermissionRequestError,
} from "../lib/tool-permission-mode.js";

export function createToolPermissionModeController({
  state, dom, preferences, recordControlEvent, getComposerSessionId,
  client, selectedEnvironmentId = () => "",
}) {
  const keyOf = (sessionId, environmentId = selectedEnvironmentId()) =>
    JSON.stringify([environmentId, sessionId]);
  const currentKey = () => keyOf(getComposerSessionId());
  const lastMode = () => preferences.loadLastToolPermissionMode(normalizeToolPermissionMode);
  const readMode = (value) => TOOL_PERMISSION_MODES.includes(value) ? value : "ask";
  const pending = new Set();
  let choiceRevision = 0;

  function currentToolPermissionMode() {
    if (!getComposerSessionId()) return lastMode();
    return readMode(state.sessionModes[currentKey()]?.toolPermissionMode);
  }

  function permissionSettings() {
    const draft = !getComposerSessionId() || state.sessionModes[currentKey()]?.draft;
    return {
      toolPermissionMode: currentToolPermissionMode(),
      ...(draft && state.config?.backend === "runtime" ? { initializeSessionPermission: true } : {}),
    };
  }

  function clearSessionMode(sessionId) {
    if (sessionId) delete state.sessionModes[keyOf(sessionId)];
  }

  // New chats have no record until the first submission. Never use the new-chat
  // preference when opening an existing chat, even if its snapshot lacks a mode.
  function initializeSessionMode(sessionId) {
    if (!sessionId) return;
    state.sessionModes[keyOf(sessionId)] ??= { toolPermissionMode: lastMode(), draft: true };
  }

  // A history read may finish after a newer selection has already been saved.
  // A read begun during a save can also contain the previous server value.
  function capturePermissionRead(sessionId, environmentId) {
    const key = keyOf(sessionId, environmentId);
    const selection = state.sessionModes[key];
    const saving = pending.has(key);
    return () => !saving && state.sessionModes[key] === selection;
  }

  function applySessionPermission(payload, scope) {
    if (scope.stalePermission) return;
    if (scope.environmentId !== selectedEnvironmentId()) return;
    if (scope.viewVersion !== undefined && state.sessionViewVersion !== scope.viewVersion) return;
    if (payload.sessionId && payload.sessionId !== scope.sessionId) return;
    const key = keyOf(scope.sessionId, scope.environmentId);
    if (pending.has(key)) return;
    state.sessionModes[key] = { toolPermissionMode: readMode(payload.toolPermissionMode) };
    if (key === currentKey()) renderPermissionMode();
  }

  function submittedSessionPermission(attempt) {
    if (!attempt.settings?.initializeSessionPermission || attempt.action !== "send") return;
    const { environmentId, sessionId } = attempt.payload.scope;
    const key = keyOf(sessionId, environmentId);
    const selection = state.sessionModes[key];
    if (!selection?.draft) return;
    state.sessionModes[key] = { toolPermissionMode: selection.toolPermissionMode };
    // A selection made while the first send was in flight belongs to the next turn.
    if (selection.toolPermissionMode !== attempt.settings.toolPermissionMode)
      void persist(sessionId, environmentId, selection.toolPermissionMode);
  }

  async function refreshSessionPermission(message) {
    if (message && (message.type !== "workspace_changed" || !message.resources?.includes("session-permissions"))) return;
    const environmentId = selectedEnvironmentId();
    if (message && message.environment !== environmentId) return;
    const sessionId = state.currentSessionId || getComposerSessionId();
    const key = keyOf(sessionId, environmentId);
    const before = state.sessionModes[key];
    if (!sessionId || before?.draft || state.config?.backend !== "runtime" || !client?.getSessionPermission) return;
    if (pending.has(key)) {
      if (before) before.refresh = true;
      return;
    }
    const reading = { ...before };
    state.sessionModes[key] = reading;
    try {
      const payload = await client.getSessionPermission(sessionId, environmentId);
      if (state.sessionModes[key] === reading) applySessionPermission(payload, { sessionId, environmentId });
    } catch {
      if (state.sessionModes[key] === reading) applySessionPermission({}, { sessionId, environmentId });
    }
  }

  async function persist(sessionId, environmentId, mode, revision) {
    const key = keyOf(sessionId, environmentId);
    pending.add(key);
    const selection = { toolPermissionMode: mode };
    state.sessionModes[key] = selection;
    if (currentKey() === key) renderPermissionMode();
    try {
      const saved = await client.setSessionPermission(sessionId, mode, environmentId);
      if (saved.sessionId !== sessionId || saved.toolPermissionMode !== mode) throw new Error("permission_mismatch");
    } catch {
      if (state.sessionModes[key] !== selection) return;
      selection.toolPermissionMode = "ask";
      selection.refresh = true;
      recordControlEvent({ type: "control", name: "Permission change not confirmed",
        tone: "failed", summary: "Could not confirm the conversation permission. Check the current mode before sending." });
      return;
    } finally {
      pending.delete(key);
      if (key === currentKey()) renderPermissionMode();
      if (selection.refresh && state.sessionModes[key] === selection && environmentId === selectedEnvironmentId())
        void refreshSessionPermission();
    }
    if (revision === choiceRevision) preferences.saveLastToolPermissionMode(mode);
  }

  function setToolPermissionMode(mode) {
    const sessionId = getComposerSessionId();
    if (!sessionId || pending.has(currentKey())) return;
    const unavailable = toolPermissionRequestError(mode, state.config);
    if (unavailable) {
      recordControlEvent({
        type: "control", name: "Tool permission mode unavailable",
        tone: "failed", summary: unavailable.message,
      });
      return;
    }
    const normalized = normalizeToolPermissionMode(mode);
    const key = currentKey();
    const draft = state.sessionModes[key]?.draft;
    state.permissionModeMenuOpen = false;
    dom.permissionModeButton.focus();
    choiceRevision += 1;
    if (!draft && state.config?.backend === "runtime")
      return persist(sessionId, selectedEnvironmentId(), normalized, choiceRevision);
    preferences.saveLastToolPermissionMode(normalized);
    state.sessionModes[key] = { toolPermissionMode: normalized, draft: true };
    renderPermissionMode();
  }

  function isFullPlusUnavailable(mode) {
    if (mode !== "full_plus") return false;
    return !supportsFullPlus(state.config);
  }

  function renderPermissionOption(itemMode, currentMode) {
    const item = toolPermissionModeMeta(itemMode);
    const selected = itemMode === currentMode;
    const unavailable = isFullPlusUnavailable(itemMode);
    const description = unavailable
      ? "Unavailable on this server"
      : item.description;
    return `
      <button class="permission-mode-option ${selected ? "selected" : ""}" type="button"
        role="menuitemradio" aria-checked="${selected ? "true" : "false"}"
        ${unavailable ? 'disabled aria-disabled="true"' : ""}
        tabindex="${selected ? "0" : "-1"}" data-mode="${escapeAttribute(itemMode)}">
        <strong>${escapeHtml(item.label)}</strong><small>${escapeHtml(description)}</small>
      </button>`;
  }

  function renderPermissionMode() {
    const mode = currentToolPermissionMode();
    const meta = toolPermissionModeMeta(mode);
    const unavailable = toolPermissionRequestError(mode, state.config);
    dom.permissionModeButton.innerHTML = `<span class="permission-mode-label">${escapeHtml(meta.label)}</span>`;
    dom.permissionModeButton.title = unavailable?.message || meta.title;
    dom.permissionModeButton.disabled = !getComposerSessionId() || pending.has(currentKey());
    dom.permissionModeButton.classList.toggle("full", mode !== "ask");
    dom.permissionModeButton.classList.toggle("open", state.permissionModeMenuOpen);
    dom.permissionModeButton.setAttribute("aria-expanded", state.permissionModeMenuOpen ? "true" : "false");
    dom.permissionModeMenu.classList.toggle("open", state.permissionModeMenuOpen);
    dom.permissionModeMenu.hidden = !state.permissionModeMenuOpen;
    dom.permissionModeMenu.setAttribute("role", "menu");
    dom.permissionModeMenu.innerHTML = TOOL_PERMISSION_MODES
      .map((itemMode) => renderPermissionOption(itemMode, mode))
      .join("");
    dom.permissionModeMenu.querySelectorAll(".permission-mode-option")
      .forEach((button) => {
        button.addEventListener("click", () => setToolPermissionMode(button.dataset.mode));
      });
  }

  return {
    clearSessionMode, currentToolPermissionMode, initializeSessionMode,
    renderPermissionMode, setToolPermissionMode, permissionSettings,
    capturePermissionRead, applySessionPermission, refreshSessionPermission, submittedSessionPermission,
  };
}
