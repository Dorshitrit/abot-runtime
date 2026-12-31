import { escapeHtml } from "../../lib/text-format.js";
import { renderViewTabs } from "../view-tabs.js";
import { canCheckMacPermissions, canCheckNativePermissions, permissionsMatchConnection, permissionsMatchNativeOwner } from "./macos-permission-scopes.js";

export function hasNativePermissionSurface(snapshot) {
  if (snapshot?.identity?.os === "macos") return true;
  if (!snapshot?.nativePermissions) return false;
  return snapshot.nativePermissions.reason !== "native_macos_unavailable";
}
export function permissionSummary(receipt) {
  if (!receipt) return "not checked";
  if (receipt.permissions.screenRecording !== "granted") return "action needed";
  if (receipt.permissions.accessibility !== "granted") return "action needed";
  return "granted";
}
export function macPermissionSummary(snapshot, receipt, nativeReceipt) {
  const parts = [];
  if (hasNativePermissionSurface(snapshot)) {
    const native = snapshot.nativePermissions;
    const current = permissionsMatchNativeOwner(nativeReceipt, snapshot, native?.environmentId) ? nativeReceipt : null;
    parts.push(`SYSTEM · ${native?.available ? permissionSummary(current) : "unavailable"}`);
  }
  if (snapshot?.identity?.os === "macos" && snapshot.connected) {
    const current = permissionsMatchConnection(receipt, snapshot) ? receipt : null;
    parts.push(`Companion · ${canCheckMacPermissions(snapshot) ? permissionSummary(current) : "update needed"}`);
  }
  return parts.join(" · ");
}
function permissionStatusLabel(status) {
  if (status === "granted") return "Granted";
  if (status === "required") return "Required";
  return "Not checked";
}
function requestFeedback(receipt, label, status) {
  if (status === "granted") return `<p role="status">${label} granted.</p>`;
  const app = receipt.scope === "companion" ? "the companion’s “node” process" : "Terminal or the app that started ABot";
  return `<p role="status">${label} is still required. In System Settings → Privacy &amp; Security → ${label}, enable ${app}, then choose Check again.</p>`;
}
function permissionAction(label, permission, status, selector, disabled) {
  if (status !== "required") return "";
  return `<button type="button" data-${selector}-permission-request="${permission}" ${disabled ? "disabled" : ""}>Allow ${label}</button>`;
}
function permissionRow(label, permission, receipt, selector, disabled) {
  const status = permission === "screen_recording" ? receipt?.permissions.screenRecording : receipt?.permissions.accessibility;
  return `<div class="system-host-permission-row"><strong>${label}</strong>
    <span class="system-host-permission-state" data-granted="${status === "granted"}">${permissionStatusLabel(status)}</span>
    ${permissionAction(label, permission, status, selector, disabled)}
    ${receipt?.requestedPermission === permission ? requestFeedback(receipt, label, status) : ""}</div>`;
}
function renderPermissionHelp(receipt, permissionHelp) {
  if (!receipt) return "";
  const showPath = receipt.requestedPermission && permissionSummary(receipt) !== "granted";
  return `<details class="system-host-permission-info" ${showPath ? "open" : ""}>
      <summary>Which app should I allow?</summary>
      <code class="system-host-permission-path" dir="ltr">${escapeHtml(receipt.executablePath)}</code>
      <p class="system-host-note">${permissionHelp}${receipt.restartMayBeRequired ? " You may need to restart the app for changes to take effect." : ""}</p>
    </details>`;
}
function renderPermissionRoute({ title, description, selector, available, receipt, identity, permissionHelp, error, disabled }) {
  return `<section class="system-host-permission-route" data-permission-route="${selector}">
    <div class="system-host-permission-heading"><h4>${title}</h4>
      ${available ? `<button type="button" data-${selector}-permissions-check ${disabled ? "disabled" : ""}>${receipt ? "Check again" : "Check permissions"}</button>` : ""}</div>
    <p class="system-host-note">${escapeHtml(description)}</p>
    ${available ? permissionRow("Screen Recording", "screen_recording", receipt, selector, disabled) + permissionRow("Accessibility", "accessibility", receipt, selector, disabled) : ""}
    ${identity ? `<p class="system-host-note">${identity}</p>` : ""}
    ${renderPermissionHelp(receipt, permissionHelp)}
    ${error ? `<p role="alert" class="error-text">${escapeHtml(error)}</p>` : ""}
  </section>`;
}
function nativeUnavailableDescription(native) {
  if (!native) return "Update ABot to check the native SYSTEM route. Companion approval does not confirm SYSTEM access.";
  if (native.reason === "native_macos_unavailable") return "The selected Runtime is not running natively on macOS. Companion permissions do not grant SYSTEM access on another computer.";
  if (native.reason === "local_browser_required") return "Open ABot’s local Web UI on the Mac running the Runtime to prepare SYSTEM permissions.";
  if (native.reason === "runtime_not_started") return "Start the selected Runtime, then refresh Computer access to prepare SYSTEM permissions.";
  return "The selected Runtime cannot report its permission identity. Update or reconnect it, then refresh Computer access.";
}
function renderNativePermissionPanel(native, nativeAvailable, nativeReceipt, nativeMacPermissionError, disabled) {
  return renderPermissionRoute({
    title: "Direct commands", selector: "native-mac", available: nativeAvailable, receipt: nativeReceipt,
    description: nativeAvailable ? "Allow Terminal or the app that started ABot to run SYSTEM commands." : nativeUnavailableDescription(native),
    identity: nativeAvailable ? `Runtime computer: <strong>${escapeHtml(native.computerName)}</strong> · Environment: <strong>${escapeHtml(native.environmentId)}</strong>` : "",
    permissionHelp: "This is the Runtime process. macOS may list the app that started it instead.",
    error: nativeMacPermissionError, disabled,
  });
}
function renderCompanionPermissionPanel(snapshot, companionReceipt, macPermissionError, disabled) {
  const companionAvailable = canCheckMacPermissions(snapshot);
  return renderPermissionRoute({
    title: "Desktop tools", selector: "mac", available: companionAvailable, receipt: companionReceipt,
    description: companionAvailable ? "Companion needs access to capture the screen and control apps." : "Connect or update the Mac companion to check its permissions here.",
    identity: `Companion computer: <strong>${escapeHtml(snapshot.identity.name || "Connected Mac")}</strong>`,
    permissionHelp: "macOS may list several apps named “node”. Match this exact path.",
    error: macPermissionError, disabled,
  });
}
function renderMacPermissionPanels(macTabsId, nativeAvailable, nativePanel, companionPanel) {
  if (!nativePanel) return companionPanel;
  if (!companionPanel) return nativePanel;
  return renderViewTabs({
    id: macTabsId, label: "Mac permission settings",
    active: nativeAvailable ? "runtime" : "companion",
    items: [
      { id: "runtime", label: "Runtime", content: nativePanel },
      { id: "companion", label: "Companion", content: companionPanel },
    ],
  });
}
export function renderMacPermissionPreparation({ macTabsId, snapshot, macPermissions, macPermissionError, nativeMacPermissions, nativeMacPermissionError, busy, statusUnavailable }) {
  const showNative = hasNativePermissionSurface(snapshot);
  const showCompanion = snapshot?.identity?.os === "macos" && snapshot.paired;
  if (!showNative && !showCompanion) return "";
  const native = snapshot.nativePermissions;
  const nativeAvailable = canCheckNativePermissions(snapshot, native?.environmentId);
  const nativeReceipt = permissionsMatchNativeOwner(nativeMacPermissions, snapshot, native?.environmentId) ? nativeMacPermissions : null;
  const companionReceipt = permissionsMatchConnection(macPermissions, snapshot) ? macPermissions : null;
  const disabled = busy || statusUnavailable;
  const nativePanel = showNative
    ? renderNativePermissionPanel(native, nativeAvailable, nativeReceipt, nativeMacPermissionError, disabled) : "";
  const companionPanel = showCompanion
    ? renderCompanionPermissionPanel(snapshot, companionReceipt, macPermissionError, disabled) : "";
  const both = showNative && showCompanion;
  const content = renderMacPermissionPanels(macTabsId, nativeAvailable, nativePanel, companionPanel);
  return `<section class="system-host-permissions" data-system-host-mac-permissions aria-label="macOS permission preparation">
    <h3>Mac permissions</h3>
    <p class="system-host-note">${both ? "Each app needs its own approval. " : ""}Checks won’t capture your screen or start Spark.</p>
    ${content}
    <p class="system-host-note">Protected folders and individual apps may require additional approval.</p>
  </section>`;
}
