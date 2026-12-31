import { escapeAttribute as attr, escapeHtml as text } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";

export const typeLabels = { text: "Text", number: "Number", date: "Date", boolean: "Yes / No", choice: "Choice" };

const paths = {
  table: '<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M3 10h18M3 15h18M10 10v10"></path>',
  forward: '<path d="m9 6 6 6-6 6"></path>',
  addRow: '<path d="M3 4h18v6H3zM12 13v8m-4-4h8"></path>',
  trash: '<path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"></path>',
  settings: '<path d="M4 7h8m4 0h4M4 17h4m4 0h8"></path><circle cx="14" cy="7" r="2"></circle><circle cx="10" cy="17" r="2"></circle>',
  filter: '<path d="M3 5h18M6 12h12m-9 7h6"></path>',
  columns: '<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M9 4v16m6-16v16"></path>',
  expand: '<path d="M14 4h6v6m-6 0 6-6M4 14v6h6m0-6-6 6"></path>',
  up: '<path d="M12 19V5m-6 6 6-6 6 6"></path>',
  down: '<path d="M12 5v14m-6-6 6 6 6-6"></path>',
  close: '<path d="m6 6 12 12M6 18 18 6"></path>',
};

export function icon(name) {
  if (name === "sync") return workspaceIcon("refresh");
  if (["plus", "search", "restore", "back"].includes(name)) return workspaceIcon(name);
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
}

export function iconButton(action, name, label, extra = "") {
  return `<button type="button" class="tables-icon workspace-link" data-do="${action}" title="${attr(label)}" aria-label="${attr(label)}" ${extra}>${icon(name)}</button>`;
}

export function option(value, label, selected) {
  return `<option dir="auto" value="${attr(value)}"${value === selected ? " selected" : ""}>${text(label)}</option>`;
}

export function searchBox(value, label, placeholder = label) {
  return `<form class="tables-search" data-search>
    <label class="workspace-search">${workspaceIcon("search")}<input name="search" type="search" dir="auto"
      aria-label="${attr(label)}" placeholder="${attr(placeholder)}" value="${attr(value)}"></label>
    <button type="submit" class="workspace-action">Search</button>${value ? iconButton("clear-search", "close", "Clear search") : ""}</form>`;
}

export function typedControl(column, value, attrs) {
  const valueText = value == null ? "" : String(value);
  if (column.type === "choice" || column.type === "boolean") {
    const options = column.type === "boolean" ? ["true", "false"] : column.options;
    const labels = { true: "Yes", false: "No" };
    return `<select dir="auto" ${attrs}>${option("", "—", valueText)}${options.map(item =>
      option(item, column.type === "boolean" ? labels[item] : item, valueText)).join("")}</select>`;
  }
  const settings = column.type === "date"
    ? 'type="date" min="0001-01-01" max="9999-12-31"'
    : 'type="text" inputmode="decimal" maxlength="259" pattern="[+\\-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)" title="Enter a decimal number"';
  return `<input ${settings} value="${attr(valueText)}" ${attrs}>`;
}

export function rowText(value) {
  if (value === null || value === undefined || value === "") return "Empty";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

export const pageSize = 50;
