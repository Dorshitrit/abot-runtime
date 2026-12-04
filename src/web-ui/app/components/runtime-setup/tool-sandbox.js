import { renderToolSandboxControl } from "../tool-sandbox-control.js";

async function loadFile(client, environmentId) {
  const result = await client.loadConfigDashboard(environmentId, { settled: true });
  const file = result?.dashboard?.files?.runtime;
  if (!file?.exists || !file.config || !file.revision || file.invalidJson)
    throw new Error("Runtime configuration is unavailable.");
  return file;
}

/** Plugin edits can advance the same root revision while onboarding is open. */
export function createSetupToolSandbox(client) {
  let saved;
  let needsConfirmation = false;
  function reset() {
    saved = undefined;
    needsConfirmation = false;
  }

  async function load(environment, isCurrent) {
    if (!client) return;
    try {
      const file = await loadFile(client, environment);
      if (isCurrent()) {
        saved = file.config.toolSandboxEnabled === true;
        needsConfirmation = false;
      }
    } catch {
      if (isCurrent()) saved = undefined;
    }
  }

  async function save(enabled, environment, isCurrent) {
    needsConfirmation = true;
    const file = await loadFile(client, environment);
    if (!isCurrent()) return;
    const current = file.config.toolSandboxEnabled === true;
    if (current !== saved) {
      saved = current;
      throw new Error("The sandbox setting changed. Review the latest selection and try again.");
    }
    await client.saveConfigFile({
      environmentId: environment, kind: "runtime", id: file.id,
      expectedRevision: file.revision,
      config: { ...file.config, toolSandboxEnabled: enabled },
    });
    if (isCurrent()) {
      saved = enabled;
      needsConfirmation = false;
    }
  }

  function markup(busy) {
    if (!client) return "";
    const unavailable = saved === undefined;
    const reload = unavailable && !busy && !needsConfirmation
      ? '<p role="status">Sandbox preference unavailable.</p><button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="plugins-reload">Reload preference</button>' : "";
    return renderToolSandboxControl({ enabled: saved, disabled: busy || unavailable || needsConfirmation, onboarding: true }) + reload;
  }

  return { reset, load, save, markup, get needsConfirmation() { return needsConfirmation; } };
}
