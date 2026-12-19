import { computerAccessWidgetSummary } from "./home-widget-summary.js";
import { canCheckNativePermissions, permissionsMatchNativeOwner } from "./macos-permission-scopes.js";
import { hostSetupIsReady } from "./rendering.js";

function hasUncheckedDirectAccess(state) {
  const { snapshot } = state;
  if (state.busy || state.message || !snapshot?.readiness?.directAccessReady) return false;
  if (snapshot.connected || snapshot.paired) return false;
  const environmentId = snapshot.nativePermissions?.environmentId;
  return canCheckNativePermissions(snapshot, environmentId)
    && !permissionsMatchNativeOwner(state.nativeMacPermissions, snapshot, environmentId);
}

/** A connection badge never implies that either process has macOS permission grants. */
export function computerConnectionCardSummary(state, supported) {
  const summary = computerAccessWidgetSummary(state, supported);
  const identity = state.snapshot?.identity;
  const os = { macos: "macOS", windows: "Windows", linux: "Linux" }[identity?.os] || identity?.os;
  const identityText = [identity?.name, os, identity?.user].filter(Boolean).join(" · ");
  const attention = summary.tone === "attention";
  const connected = supported && !state.statusUnavailable && !state.busy && hostSetupIsReady(state.snapshot);
  if (supported && !connected && summary.tone === "neutral" && hasUncheckedDirectAccess(state))
    return { detail: summary.detail, status: "Direct access", hint: "Not checked", tone: summary.tone, actionLabel: "Manage" };
  const status = connected && attention ? "Needs attention" : summary.status;
  let detail = summary.detail || summary.title;
  if (connected && !attention && identityText) detail = identityText;
  let tone = summary.tone;
  if (connected && !attention) tone = "success";
  return { detail, status, tone, actionLabel: "Manage" };
}
