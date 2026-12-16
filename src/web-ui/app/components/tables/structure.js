import { escapeAttribute as attr, escapeHtml as text } from "../../lib/text-format.js";
import { draftColumns } from "../../lib/tables-drafts.js";
import { icon, iconButton, option, typeLabels } from "./controls.js";
import { renderGrid } from "./grid.js";

function columnEditor(column, index, columns) {
  const position = index + 1;
  const availableTypes = Object.entries(typeLabels).map(([id, label]) => option(id, label, column.type));
  const options = column.type === "choice" ? `<label>Choices, one per line
    <textarea dir="auto" rows="3" data-field="options" data-column="${index}" required>\n${text(column.options)}</textarea></label>` : "";
  return `<div class="tables-definition">
    <span>${position}</span>
    <label>Name<input data-field="name" data-column="${index}" aria-label="Column ${position} name"
      value="${attr(column.name)}" dir="auto" maxlength="120" placeholder="Column name" required></label>
    <label>Type<select data-field="type" data-column="${index}" aria-label="Column ${position} type">${availableTypes.join("")}</select></label>
    <div class="tables-actions">
      ${iconButton("up", "up", "Move column " + position + " up", `data-index="${index}" ${index ? "" : "disabled"}`)}
      ${iconButton("down", "down", "Move column " + position + " down", `data-index="${index}" ${position === columns.length ? "disabled" : ""}`)}
      ${iconButton("remove", "trash", "Remove column " + position, `data-index="${index}" ${columns.length === 1 ? "disabled" : ""}`)}
    </div>
    ${options}
  </div>`;
}

export function renderStructure({ structure, page, edits }) {
  const creating = !page?.table;
  const preview = edits.added.length ? renderGrid(draftColumns(structure), edits) : "";
  const firstRows = `<section><h4>Initial rows</h4>${preview || `<button data-do="add-row">${icon("addRow")}Add first row</button>`}</section>`;
  return `<div class="tables-line"><h3>${creating ? "New table" : "Edit table"}</h3>
      <button data-do="discard">${icon("back")}Cancel</button></div>
    <form data-schema>
      <label>Table name<input type="text" data-field="name" dir="auto" maxlength="120" required
        placeholder="Name your table" value="${attr(structure.name)}"></label>
      <label>Description (optional)<textarea rows="2" data-field="description" dir="auto" maxlength="2000">\n${text(structure.description)}</textarea></label>
      <div class="tables-line"><h4>Columns</h4><button type="button" data-do="add" ${structure.columns.length >= 128 ? "disabled" : ""}>
        ${icon("plus")}Add column</button></div>
      <div class="tables-definitions">${structure.columns.map(columnEditor).join("")}</div>
    </form>${creating ? firstRows : ""}`;
}
