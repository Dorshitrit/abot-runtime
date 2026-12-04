const description = "ABot checks when you turn this on and when the Runtime starts. It applies and verifies available sandbox tool updates in the background on this computer.";
const confirmation = description + " The sandbox may restart while idle. Linux may ask for administrator approval.";

function preference(result) {
  if (result?.ok !== true || typeof result.available !== "boolean" || typeof result.enabled !== "boolean")
    throw new Error("Invalid sandbox preference");
  return result;
}

/** This machine preference is independent of the environment configuration draft. */
export function createSandboxAutoUpdateControl(client, confirm, onEnabled) {
  let root, input, row, feedback, reload, saved, reading, action, message = "", expired = false;
  function render() {
    if (!root) return;
    row.hidden = saved?.available !== true;
    input.checked = saved?.enabled === true;
    input.disabled = Boolean(reading || action);
    feedback.textContent = message;
    feedback.hidden = !message;
    reload.hidden = !message || expired || Boolean(action || reading);
  }
  function visible() {
    return root?.isConnected && !root.ownerDocument?.hidden && !root.closest("[hidden], [inert], fieldset:disabled");
  }
  async function refresh() {
    if (!root || reading || action) return;
    const source = root, token = reading = {};
    message = "";
    render();
    try {
      const result = preference(await client.getToolSandboxAutoUpdate());
      if (root === source && token === reading) saved = result;
    } catch (error) {
      if (root === source && token === reading) {
        saved = undefined;
        showFailure(error, "Could not read the automatic update preference. Reload it to check its status.");
      }
    } finally {
      if (token === reading) { reading = undefined; render(); }
    }
  }
  async function change() {
    if (!visible() || !saved?.available || reading || action) return;
    const source = root, enabled = input.checked, token = action = {saving: false};
    render();
    try {
      if (enabled && !await confirm(confirmation, {title: "Allow automatic sandbox updates?", confirmLabel: "Allow updates"})) return;
      if (action !== token || root !== source || !visible()) return;
      token.saving = true;
      const result = preference(await client.setToolSandboxAutoUpdate(enabled));
      if (root === source) {
        saved = result;
        if (result.available && result.enabled) void onEnabled();
      }
    } catch (error) {
      if (root === source) {
        saved = undefined;
        showFailure(error, "Could not confirm the automatic update preference. Reload it before trying again.");
      }
    } finally {
      if (action === token) {
        action = undefined;
        render();
        if (root !== source && root) void refresh();
      }
    }
  }
  function showFailure(error, ordinaryMessage) {
    expired = error?.code === "local_request_required";
    message = expired ? "Refresh ABot on this computer to access the automatic update preference." : ordinaryMessage;
  }
  function mount(element) {
    if (root === element) return;
    if (!action?.saving) action = undefined;
    reading = saved = undefined;
    message = "";
    expired = false;
    root = element;
    if (!root) return;
    root.innerHTML = `<div class="tool-sandbox-heading" data-auto-update-row hidden>
      <div><label for="sandboxAutoUpdate">Update sandbox tools automatically</label>
        <p id="sandboxAutoUpdateHelp">${description}</p></div>
      <label class="plugin-capability-switch"><input id="sandboxAutoUpdate" data-auto-update-input type="checkbox" role="switch" aria-describedby="sandboxAutoUpdateHelp"><span aria-hidden="true"></span></label>
    </div><p role="status" data-auto-update-feedback hidden></p><button type="button" data-auto-update-reload hidden>Reload preference</button>`;
    row = root.querySelector("[data-auto-update-row]");
    input = root.querySelector("[data-auto-update-input]");
    feedback = root.querySelector("[data-auto-update-feedback]");
    reload = root.querySelector("[data-auto-update-reload]");
    input.addEventListener("change", () => { if (root === element) void change(); });
    reload.addEventListener("click", () => { if (root === element && visible()) void refresh(); });
    render();
  }
  return {mount, refresh, installed() {
    if (!root || saved?.available || action) return;
    reading = undefined;
    void refresh();
  }};
}
