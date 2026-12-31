import { escapeAttribute, escapeHtml, textOf } from "../../lib/text-format.js";
import { groupModelSelectorOptions } from "../../lib/model-selector-options.js";
import { renderProviderIcon } from "../model-provider-icon.js";
import { MODEL_EXECUTION_ROUTES } from "../model-route-choices.js";
import { modelRoutePresentation } from "./model-route.js";

const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function renderModelButton(model, state) {
  const active = model.id === state.selectedConfigModelId;
  const { label, model: modelName, contextWindowTokens, capabilities } = model.config ?? {};
  const modalities = capabilities?.inputModalities;
  const image = Array.isArray(modalities) && modalities.includes("image");
  const status = model.registered === false ? "Not registered" : image ? "image input" : "text input";
  const route = modelRoutePresentation(state.configDashboard, model);
  const context = Number.isSafeInteger(contextWindowTokens) && contextWindowTokens > 0
    ? compactTokens.format(contextWindowTokens) : "";
  return `<button class="config-model-button ${active ? "active" : ""}" type="button"
    data-config-action="select-model" data-model-id="${escapeAttribute(model.id)}"
    data-model-search="${escapeAttribute([label, modelName, model.id].join(" ").toLowerCase())}"
    data-route="${route.name}" title="${escapeAttribute(model.id)} · ${status} · ${escapeAttribute(route.label)}"
    aria-pressed="${active}" ${active ? 'aria-current="true"' : ""}>
    <span>${escapeHtml(label || model.id)}</span>
    <small class="model-window" title="${context ? contextWindowTokens + " tokens" : ""}">${context}</small>
    <small class="model-route">${route.name}</small>
    <small class="${image || model.registered === false ? "model-status" : "sr-only"}">${status}</small>
  </button>`;
}

export function renderModelProfiles(models, state, disclosure = new Map()) {
  const groups = groupModelSelectorOptions(models.map((model) => ({
    providerId: textOf(model.config?.provider), model,
  })));
  const providers = state.configDashboard?.files?.runtime?.config?.models?.providers;
  return `<div class="config-model-list" aria-label="Model profiles">
    <div class="model-list-filters">
      <input type="search" data-view-control="model-search" aria-label="Search models" placeholder="Find model" autocomplete="off">
      <select data-view-control="model-connection" aria-label="Filter by connection">
        <option value="">All connections</option>
        ${groups.map(({ id }) => `<option value="${escapeAttribute("provider:" + id)}">${escapeHtml(id || "Unassigned provider")}</option>`).join("")}
      </select>
      <select data-view-control="model-route" aria-label="Filter by route">
        <option value="">All routes</option>${Object.values(MODEL_EXECUTION_ROUTES).map(({ name }) => `<option>${name}</option>`).join("")}
      </select>
    </div>
    ${groups.map(({ id, options }, index) => {
      const open = disclosure.get(id) ?? (index === 0);
      return `<details class="config-model-provider-group" data-model-provider="${escapeAttribute(id)}" ${open ? "open" : ""}>
        <summary class="config-model-provider-heading">
          ${renderProviderIcon(providers?.[id]?.type)}
          <span>${escapeHtml(id || "Unassigned provider")}</span><small>${options.length}</small>
        </summary>
        <div class="config-model-provider-models">
          ${options.map(({ model }) => renderModelButton(model, state)).join("")}
        </div>
      </details>`;
    }).join("")}
    <p class="model-list-empty" data-model-list-empty role="status" hidden>${models.length ? "No matching models" : "No model profiles"}</p>
  </div>`;
}

export function captureModelList(root) {
  const list = root.querySelector(".config-model-list");
  return {
    search: list?.querySelector('[data-view-control="model-search"]')?.value,
    connection: list?.querySelector('[data-view-control="model-connection"]')?.value,
    route: list?.querySelector('[data-view-control="model-route"]')?.value,
    scrollTop: list?.scrollTop,
    disclosure: new Map(Array.from(root.querySelectorAll("details[data-model-provider]"), (group) => [
      group.dataset.modelProvider,
      group.dataset.beforeFilter === undefined ? group.open : group.dataset.beforeFilter === "true",
    ])),
  };
}

export function mountModelList(root, previous) {
  const list = root.querySelector(".config-model-list");
  if (!list) return;
  const search = list.querySelector('[data-view-control="model-search"]');
  const connection = list.querySelector('[data-view-control="model-connection"]');
  const route = list.querySelector('[data-view-control="model-route"]');
  const groups = list.querySelectorAll("details[data-model-provider]");
  function filter() {
    const query = search.value.trim().toLowerCase();
    const filtering = Boolean(query || connection.value || route.value);
    let total = 0;
    for (const group of groups) {
      const provider = group.dataset.modelProvider;
      const matches = !connection.value || connection.value === "provider:" + provider;
      let count = 0;
      for (const button of group.querySelectorAll("[data-model-id]")) {
        button.hidden = !matches || !button.dataset.modelSearch.includes(query) ||
          Boolean(route.value && button.dataset.route !== route.value);
        if (!button.hidden) count++;
      }
      group.querySelector("small").textContent = String(count);
      group.hidden = count === 0;
      if (filtering) {
        group.dataset.beforeFilter ??= String(group.open);
        group.open = count > 0;
      } else if (group.dataset.beforeFilter !== undefined) {
        group.open = group.dataset.beforeFilter === "true";
        delete group.dataset.beforeFilter;
      }
      total += count;
    }
    list.querySelector("[data-model-list-empty]").hidden = total !== 0;
  }
  search.value = previous.search ?? "";
  connection.value = previous.connection ?? "";
  if (connection.selectedIndex === -1) connection.value = "";
  route.value = previous.route ?? "";
  search.addEventListener("input", filter);
  connection.addEventListener("change", filter);
  route.addEventListener("change", filter);
  filter();
  list.scrollTop = previous.scrollTop ?? 0;
}
