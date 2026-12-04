export function renderToolSandboxControl({ enabled, disabled = false, onboarding = false, actions = "" }) {
  const id = onboarding ? "setupToolSandbox" : "configToolSandbox";
  const binding = onboarding
    ? 'data-setup-tool-sandbox="enabled"'
    : 'data-config-action="field" data-kind="runtime" data-id="runtime" data-path=\'["toolSandboxEnabled"]\' data-value-type="boolean"';
  const activation = onboarding ? "Takes effect when you finish setup." : "Save and restart the Runtime to apply changes.";
  return `<fieldset class="tool-sandbox-card" aria-labelledby="${id}Label" ${onboarding ? "" : "data-tool-sandbox-settings"}>
    <div class="tool-sandbox-heading">
      <div><label class="tool-sandbox-title" id="${id}Label" for="${id}">Sandbox terminal commands</label>
        <p id="${id}Help">Run commands in an isolated Linux workspace. Approved commands save eligible files in your selected project. Without a project, you can download session files from the conversation. Desktop access is separate.</p></div>
      <label class="plugin-capability-switch"><input id="${id}" type="checkbox" role="switch" ${binding} aria-labelledby="${id}Label" aria-describedby="${id}Help ${id}Activation" ${enabled ? "checked" : ""} ${disabled ? "disabled" : ""}><span aria-hidden="true"></span></label>
    </div>
    <div data-tool-sandbox-host></div>
    <div class="tool-sandbox-footer"><small id="${id}Activation">${activation}</small>${actions}</div>
  </fieldset>`;
}
