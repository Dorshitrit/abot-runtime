import { escapeHtml } from "../lib/text-format.js";

export const MODEL_EXECUTION_ROUTES = Object.freeze({
  __proto__: null,
  "execution-agent-v1": Object.freeze({
    name: "EA",
    label: "Execution Agent",
    path: "M2 12a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Zm5 0h14m-5-5 5 5-5 5",
    description: "Best for strong local and cloud models that can use tools directly.",
    guidance: "One agent handles the task from start to finish, often with fewer calls.",
  }),
  "supervisor-worker-v1": Object.freeze({
    name: "SA",
    label: "Supervisor Agent",
    path: "M2 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm4 0h2c5 0 2-7 7-7h2m-9 7c5 0 2 7 7 7h2M17 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm0 14a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z",
    description: "Best for less capable local models that need more guidance.",
    guidance: "A supervisor can break the task into steps, delegate work and check results.",
  }),
});

export function renderModelRouteChoices({ selected, attributes, disabled = false, detailed = false }) {
  return `<div class="config-route-choices">
      ${Object.entries(MODEL_EXECUTION_ROUTES).map(([policy, { name, path, label, description, guidance }]) => {
        return `<label class="config-route-option" data-route="${name}">
          <span class="config-route-name">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65"
              stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${path}"></path></svg>
            ${name}
            <input type="radio" ${attributes(policy)}
              value="${policy}" ${selected === policy ? "checked" : ""} ${disabled ? "disabled" : ""}>
          </span>
          <strong>${escapeHtml(label)}</strong>
          <span class="config-route-description">${escapeHtml(detailed ? `${description} ${guidance}` : description)}</span>
        </label>`;
      }).join("")}
    </div>`;
}
