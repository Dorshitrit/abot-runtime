import { escapeAttribute as attr, escapeHtml as text, formatTime } from "../../lib/text-format.js";
import { icon, iconButton, option, pageSize, rowText, searchBox, typedControl, typeLabels } from "./controls.js";

const operators = { eq: "is", contains: "contains", gte: "at least", lte: "at most", empty: "is empty" };

function columnOptions(columns, selected) {
  return columns.map(column => option(column.id, column.name, selected)).join("");
}

export function filterInputs(column, operator = "eq") {
  const comparisons = ["eq", "empty"];
  if (["text", "choice"].includes(column.type)) comparisons.push("contains");
  if (["number", "date"].includes(column.type)) comparisons.push("gte", "lte");
  const options = comparisons.map(value => option(value, operators[value], operator));
  const operatorPicker = `<select name="operator" aria-label="Comparison">${options.join("")}</select>`;
  if (operator === "empty") return operatorPicker;
  const attributes = 'name="value" aria-label="Filter value" required';
  if (column.type === "text" || operator === "contains") return operatorPicker + `<input type="text" dir="auto" ${attributes}>`;
  return operatorPicker + typedControl(column, null, attributes);
}

function filterPanel(columns, query) {
  const filters = (query.filters ?? []).map(({ columnId, operator, value }, index) => {
    const field = columns.find(column => column.id === columnId);
    return `<button data-do="remove-filter" data-index="${index}" aria-label="Remove filter ${index + 1}">
      <bdi>${text(field?.name)}</bdi> ${operators[operator]} <bdi>${text(value === undefined ? "" : rowText(value))}</bdi>${icon("close")}</button>`;
  });
  return `<details><summary>${icon("filter")}Filter</summary>
      <form class="tables-actions" data-filter>
        <select aria-label="Filter column" name="columnId">${columnOptions(columns)}</select>
        <span class="tables-actions" data-filter-type>${filterInputs(columns[0])}</span>
        <button type="submit">Add filter</button>
      </form></details>
    ${filters.join("")}`;
}

function fieldsPanel(columns, hidden) {
  const toggles = columns.map(({ id, name }) => `<label>
      <input type="checkbox" data-visibility="${attr(id)}" ${hidden.has(id) ? "" : "checked"}>
      <bdi>${text(name)}</bdi></label>`);
  return `<details><summary>${icon("columns")}Columns</summary>
      <div class="tables-fields">${toggles.join("")}</div>
    </details>`;
}

function sumPanel(columns, { sumColumnId, groupColumnId }, sums) {
  const numbers = columns.filter(column => column.type === "number");
  if (!numbers.length) return "";
  const options = columnOptions(numbers, sumColumnId);
  const groups = columnOptions(columns.filter(column => column.id !== sumColumnId), groupColumnId);
  const groupControl = `<label>Group by <select data-group>${option("", "All rows", "")}${groups}</select></label>`;
  const totals = sums.map(({ group, sum, count }) => `<strong>
    ${groupColumnId ? `<bdi>${text(rowText(group))}</bdi> · ` : ""}${text(sum)}
    <span>(${count})</span></strong>`);
  return `<div class="tables-actions tables-sums"><label>Sum <select data-sum>${option("", "None", "")}${options}</select></label>
    ${sumColumnId ? groupControl : ""}${totals.join("")}</div>`;
}

function editor(column, row, value, number) {
  const label = `${column.name || "Column"}, row ${number}`;
  const attributes = `data-cell="${attr(column.id)}" data-record="${attr(row.id)}" data-type="${column.type}" aria-label="${attr(label)}"`;
  if (column.type !== "text") return typedControl(column, value, attributes);
  return `<div class="tables-text"><textarea rows="1" dir="auto" ${attributes} maxlength="65536">\n${text(value)}</textarea>
    ${iconButton("expand", "expand", "Expand " + label)}</div>`;
}

function renderRows(rows, columns, edits, start) {
  return [...rows, ...edits.added].map((row, index) => {
    const position = index + start + 1;
    const removed = edits.removed.has(row.id);
    const patch = edits.patches.get(row.id) ?? {};
    const cells = columns.map(column => {
      const edited = Object.hasOwn(patch, column.id);
      const value = edited ? patch[column.id] : row.values[column.id];
      return `<td class="${edited ? "tables-changed" : ""}">
        ${removed ? `<span dir="auto">${text(rowText(value))}</span>` : editor(column, row, value, position)}</td>`;
    });
    const by = row.updatedAt ? `Updated ${formatTime(row.updatedAt)} by ${row.updatedBy}` : "New row";
    const title = removed ? "Undo removal of" : "Remove";
    return `<tr${removed ? ' class="tables-removed"' : ""}>
      <th scope="row" title="${attr(by)}">${row.revision ? position : "+"}</th>${cells.join("")}
      <td>${iconButton("remove-row", removed ? "restore" : "trash", title + " row " + position, `data-row="${attr(row.id)}"`)}</td>
    </tr>`;
  }).join("");
}

export function renderGrid(columns, edits, page, query = {}) {
  const headings = columns.map((column, index) => {
    const sorted = query.sort?.columnId === column.id;
    const ascending = query.sort?.direction === "asc";
    const direction = ascending ? "ascending" : "descending";
    const sortIcon = ascending ? "up" : "down";
    const title = column.name || "Column " + (index + 1);
    const label = `<bdi>${text(title)}</bdi><small>${typeLabels[column.type]}</small>`;
    const sort = `<button data-do="sort" data-id="${attr(column.id)}">${label}${sorted ? icon(sortIcon) : ""}</button>`;
    const heading = page ? sort : `<span class="tables-initial-heading" data-heading="${index}">${label}</span>`;
    return `<th scope="col" aria-sort="${sorted ? direction : "none"}">${heading}</th>`;
  });
  const rows = renderRows(page?.rows ?? [], columns, edits, query.offset ?? 0);
  return `<div class="tables-grid-scroll" tabindex="0" role="region" aria-label="Editable rows">
    <table aria-label="${attr(page?.table.name ?? "Initial rows")}">
      <thead><tr><th scope="col">#</th>${headings.join("")}<th scope="col" aria-label="Row actions"></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${rows ? "" : '<p class="tables-muted">No rows to display.</p>'}</div>
    <button data-do="add-row">${icon("plus")}Add row</button>`;
}

function pagination(page, query) {
  const start = query.offset ?? 0;
  const end = start + page.rows.length;
  if (page.total <= pageSize && !start) return "";
  return `<div class="tables-actions">${iconButton("prev", "back", "Previous page", !start ? "disabled" : "")}
    <span>${page.rows.length ? start + 1 : 0}–${end} of ${page.total}</span>
    ${iconButton("next", "forward", "Next page", end >= page.total ? "disabled" : "")}</div>`;
}

export function renderDetail({ page, query, hidden, edits }) {
  const { table } = page;
  const visible = table.columns.filter(column => !hidden.has(column.id));
  const controls = query.rowId
    ? '<button data-do="clear-view">Show all rows</button>'
    : `${searchBox(query.search, "Search rows")}${filterPanel(table.columns, query)}`;
  return `<div class="tables-line"><div class="tables-actions"><button data-do="catalog">${icon("back")}All tables</button>
      ${iconButton("refresh", "sync", "Refresh rows")}</div>
    <div class="tables-actions">
      <button data-do="structure">${icon("settings")}Edit table</button>
      ${iconButton("delete-table", "trash", "Delete table")}
    </div></div>
    <div class="tables-heading"><h3 dir="auto">${text(table.name)}</h3>
      <p dir="auto">${text(table.description)}</p>
      <small>Updated ${text(formatTime(table.updatedAt))} by ${text(table.updatedBy)}</small>
    </div>
    <div class="tables-tools">${controls}${fieldsPanel(table.columns, hidden)}</div>
    <div class="tables-line tables-summary"><span>${page.total} of ${table.rowCount} rows${query.search || query.filters?.length ? " matched" : ""}</span>
      ${pagination(page, query)}</div>
    ${renderGrid(visible, edits, page, query)}
    ${sumPanel(table.columns, query, page.sums ?? [])}`;
}
