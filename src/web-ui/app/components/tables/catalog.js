import { escapeAttribute as attr, escapeHtml as text, formatTime } from "../../lib/text-format.js";
import { icon, searchBox } from "./controls.js";

function emptyState(symbol, title, hint) {
  return `<div class="tables-empty">${icon(symbol)}<h3>${title}</h3><p>${hint}</p></div>`;
}

export function renderCatalog({ page, query }) {
  const tools = searchBox(query.search, "Search tables and cells", "Tables and cells");
  if (!page?.tables.length && query.search)
    return tools + emptyState("search", "No matches", "Try another search or clear it to see all tables.");
  if (!page?.tables.length)
    return tools + emptyState("table", "Create your first table", "Start with one column, then add rows and organize your data here.");
  const matches = new Map();
  for (const match of page.matches) {
    if (!matches.has(match.tableId)) matches.set(match.tableId, []);
    matches.get(match.tableId).push(match);
  }
  const items = page.tables.map(table => {
    const cells = matches.get(table.id) ?? [];
    const count = page.matchCounts?.[table.id];
    const results = cells.map(match => {
      const column = table.columns.find(item => item.id === match.columnId);
      return `<button class="tables-hit" data-do="open" data-id="${attr(table.id)}" data-row="${attr(match.rowId)}">
        ${icon("forward")}<bdi>${text(column?.name)}</bdi><span dir="auto">${text(match.excerpt)}</span></button>`;
    });
    if (count > cells.length) results.push(`<button class="tables-hit" data-do="matches" data-id="${attr(table.id)}">
      ${icon("search")}Show all ${count} matching cells</button>`);
    return `<li><button class="tables-record" data-do="open" data-id="${attr(table.id)}">
        <span class="tables-record-symbol">${icon("table")}</span>
        <span class="tables-record-name"><strong dir="auto">${text(table.name)}</strong>
          <small dir="auto">${text(table.description)}</small></span>
        <span class="tables-record-meta">
          <span>${table.rowCount} ${table.rowCount === 1 ? "row" : "rows"}</span>
          <span>${text(formatTime(table.updatedAt))}</span>
        </span>${icon("forward")}
      </button>${results.join("")}</li>`;
  });
  return `<div class="tables-line tables-catalog-header"><span>${page.tables.length} ${page.tables.length === 1 ? "table" : "tables"}</span>${tools}</div>
    <div class="tables-columns" aria-hidden="true"><span>Name</span><span>Rows</span><span>Last updated</span></div>
    <ul class="tables-list">${items.join("")}</ul>`;
}

export function renderTrash({ page }) {
  if (!page?.items.length) return emptyState("trash", "Trash is empty", "Deleted tables, rows and columns appear here.");
  const records = page.items.map((item, i) => `<li class="tables-line">
    <div class="tables-record-name">
      <strong dir="auto">${text(item.label)}</strong>
      <small>${text(item.kind)} · <bdi>${text(item.tableName)}</bdi> · Deleted ${text(formatTime(item.deletedAt))} · Expires ${text(formatTime(item.expiresAt))}</small>
    </div>
    <div class="tables-actions">
      <button data-do="restore" data-index="${i}">${icon("restore")}Restore</button>
      <button data-do="purge" data-index="${i}" class="tables-danger">Delete forever</button>
    </div></li>`);
  return `<p class="tables-muted">Restore deleted items within 30 days. Permanently deleting data here won’t remove copies in chats or backups.</p>
    <ul class="tables-list tables-trash">${records.join("")}</ul>`;
}
