import { escapeAttribute } from "../../lib/text-format.js";
import { renderMemoryIcon } from "./icons.js";

export function memoryActionButton(action, icon, label, { id, disabled } = {}) {
  const record = id ? `data-memory-id="${escapeAttribute(id)}"` : "";
  return `<button type="button" class="memory-icon-button"
    data-memory-management-action="${escapeAttribute(action)}" ${record}
    aria-label="${escapeAttribute(label)}" title="${escapeAttribute(label)}"
    ${disabled ? "disabled" : ""}>${renderMemoryIcon(icon)}</button>`;
}
