import { createHomePopup } from "../dashboard/home-popup.js";
import { icon } from "./controls.js";
import { workspaceIcon } from "../workspace-icon.js";

export const tablesAccessScope = "Models with access can read, create, edit, delete and restore lists and tables without approval. Data may go to cloud models.";
export const executionAgentTablesAccessScope = "The Execution Agent receives your preferences and the Agent Notes summary automatically when space allows. It can read details on demand and edit notes. Only you can edit preferences.";
export const supervisorTablesAccessScope = "For its first decision, the Supervisor Agent may see whether active tables exist and whether Agent Notes contain text. " +
  "Neither the Supervisor Agent nor its workers can read or edit Agent Notes by default. In Agent Notes you can share your preferences and summary with a specific Supervisor Agent for reading only. Details stay private from that model.";

const accessHelp = "Off blocks access to Tables and Agent Notes for all models in this environment. " +
  "When on, Execution Agent models have access unless disabled in Models. Supervisor Agent models require Tables access in Models. " +
  [tablesAccessScope, executionAgentTablesAccessScope, supervisorTablesAccessScope].join(" ");

export function createTablesAccessView({ root, home, onChange, onRetry, onOpen }) {
  root.innerHTML = `<div>
      <details>
        <summary><h3 id="tablesAccessTitle" tabindex="-1">Agent access <span>· <bdi data-access-environment></bdi></span></h3>${workspaceIcon("down")}</summary>
        <p id="tablesAccessHelp">${accessHelp}</p>
      </details>
      <p id="tablesAccessWarning">Models with access can edit or delete tables without approval. Table data and Agent Notes may go to cloud models.</p>
      <div class="tables-access-status" role="status"><span data-access-notice></span>
        <button type="button" class="workspace-action" data-access-retry hidden>Reload</button></div>
    </div>
    <label class="tables-access-switch">
      <input class="workspace-switch" type="checkbox" role="switch" aria-labelledby="tablesAccessTitle"
        aria-describedby="tablesAccessHelp" disabled>
    </label>`;
  home.innerHTML = `<button type="button" class="home-popup-trigger" data-tables-trigger aria-expanded="false" aria-controls="homeTablesPanel">
      ${icon("table")}<strong>Tables</strong><span data-tables-state aria-live="polite"></span>
      ${icon("forward")}
    </button>
    <section class="home-popup-panel" id="homeTablesPanel" aria-labelledby="homeTablesTitle">
      <div class="home-tables-actions">
        <strong id="homeTablesTitle">Agent access to Tables</strong>
        <label class="plugin-capability-switch">
          <input type="checkbox" role="switch" aria-labelledby="homeTablesTitle" aria-describedby="homeTablesHelp" disabled>
          <span aria-hidden="true"></span>
        </label>
      </div>
      <p>When enabled, models can edit or delete tables without approval. Table data and Agent Notes may go to cloud models.</p>
      <details>
        <summary>Access details ${icon("forward")}</summary>
        <div id="homeTablesHelp">${accessHelp}</div>
      </details>
      <span role="status" data-home-tables-notice></span>
      <button type="button" data-tables-open>Open Tables${icon("forward")}</button>
    </section>`;
  const trigger = home.querySelector("[data-tables-trigger]");
  const state = home.querySelector("[data-tables-state]");
  const popup = createHomePopup({ trigger, panel: home.querySelector(".home-popup-panel") });
  let currentEnvironment;
  const toggle = root.querySelector("input");
  const homeToggle = home.querySelector("input");
  const homeNotice = home.querySelector("[data-home-tables-notice]");
  const notice = root.querySelector("[data-access-notice]");
  const retry = root.querySelector("[data-access-retry]");
  const environmentLabel = root.querySelector("[data-access-environment]");
  trigger.addEventListener("click", popup.toggle);
  toggle.addEventListener("change", () => onChange(toggle.checked));
  homeToggle.addEventListener("change", () => onChange(homeToggle.checked, "home"));
  retry.addEventListener("click", onRetry);
  home.querySelector("[data-tables-open]").addEventListener("click", async () => {
    if (await onOpen()) {
      popup.close();
      root.querySelector("h3").focus();
    }
  });

  function render({ environment, access, busy, notice: message, homeFeedback }) {
    root.hidden = !environment;
    home.hidden = !environment || (access?.enabled !== false && !homeFeedback);
    if (home.hidden || currentEnvironment !== environment) {
      popup.close();
      home.querySelector("details").open = false;
    }
    currentEnvironment = environment;
    environmentLabel.textContent = environment || "";
    for (const control of [toggle, homeToggle]) {
      control.parentElement.hidden = !access;
      control.checked = access?.enabled === true;
      control.disabled = !access || Boolean(busy);
    }
    let progress = "";
    if (busy === "saving") progress = "Saving…";
    if (busy === "reading" && !access) progress = "Checking access…";
    notice.textContent = message || progress;
    homeNotice.textContent = message || progress;
    if (homeFeedback === "enabled" && access?.enabled) homeNotice.textContent = "Enabled";
    const label = access?.enabled ? "Enabled" : "Access off";
    state.textContent = progress || (message || !access ? "Check access" : label);
    retry.hidden = Boolean(access || busy);
  }

  return { render };
}
