import { createHomePopup } from "../dashboard/home-popup.js";
import { icon } from "./controls.js";

export const tablesAccessScope = "Models with access can read, create, edit, delete and restore lists and tables without approval. Data may go to cloud models.";
export const supervisorTablesAccessScope = "For its first decision, the Supervisor may see whether active tables exist and whether Agent Notes contain text. " +
  "Neither the Supervisor nor its Workers can read or edit Agent Notes.";

const accessHelp = "Off blocks access to Tables and Agent Notes for all models in this environment. " +
  tablesAccessScope + " When on, the Execution Agent receives the Agent Notes summary automatically when space allows and reads details on demand. " +
  "Supervisor models also require Tables access in Models. " + supervisorTablesAccessScope;

export function createTablesAccessView({ root, home, onChange, onRetry, onOpen }) {
  root.innerHTML = `<div>
    <h3 id="tablesAccessTitle" tabindex="-1">Agent access <span>· <bdi data-access-environment></bdi></span></h3>
    <p id="tablesAccessHelp">${accessHelp}</p>
    <div class="tables-access-status" role="status"><span data-access-notice></span>
      <button type="button" data-access-retry hidden>Reload</button></div>
    </div>
    <label class="plugin-capability-switch">
      <input type="checkbox" role="switch" aria-labelledby="tablesAccessTitle" aria-describedby="tablesAccessHelp" disabled>
      <span aria-hidden="true"></span>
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
