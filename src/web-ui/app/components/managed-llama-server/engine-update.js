import { escapeHtml } from "../../lib/text-format.js";

export function hasEngineUpdate(status, release) {
  if (status?.installation !== "installed") return false;
  if (!status.installedRelease?.tag || !release?.tag) return false;
  return status.installedRelease.tag !== release.tag;
}

export function canInstallEngine(status, release) {
  if (!release || !status?.supported || status.closed || status.busy) return false;
  if (status.ownsProcess || status.legacyOwnsProcess) return false;
  return status.installation !== "installed" || hasEngineUpdate(status, release);
}

export function engineInstallLabel(status, release, busy) {
  if (hasEngineUpdate(status, release)) return busy === "install" ? "Updating…" : "Update engine";
  return busy === "install" ? "Installing…" : "Download and install engine";
}

export function renderEngineUpdate(status, release) {
  if (!hasEngineUpdate(status, release)) return "";
  const current = escapeHtml(status.installedRelease.tag);
  const target = escapeHtml(release.tag);
  const instructions = status.ownsProcess || status.legacyOwnsProcess
    ? "Stop the running engine before updating, then start it again."
    : "Start the server after updating to use the new version.";
  return `<p class="runtime-setup-feedback">llama.cpp ${current} → ${target}. ${instructions} Your models and settings stay in place.</p>`;
}
