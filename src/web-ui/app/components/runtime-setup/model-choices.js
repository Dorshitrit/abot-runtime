import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";

/** Catalog results are suggestions. A click or keyboard selection is required. */
export function renderModelChoices({ models, selected, field, label, disabled = false }) {
  if (!models?.length) return "";
  const name = escapeAttribute(field);
  const rows = [...new Set(models)].map((model) =>
    `<label class="setup-model-choice">
      <input type="radio" name="${name}" data-runtime-setup-field="${name}" value="${escapeAttribute(model)}" ${model === selected ? "checked" : ""} ${disabled ? "disabled" : ""} />
      <bdi>${escapeHtml(model)}</bdi>
    </label>`,
  );
  return `<div class="setup-model-choices" role="radiogroup" aria-label="${escapeAttribute(label)}">${rows.join("")}</div>`;
}

/** Keep manual input and catalog selection in agreement without moving focus. */
export function syncModelChoices(container, field, selected) {
  const choices = container.querySelectorAll?.(`[data-runtime-setup-field="${field}"]`) || [];
  for (const choice of choices) choice.checked = choice.value === selected;
}
