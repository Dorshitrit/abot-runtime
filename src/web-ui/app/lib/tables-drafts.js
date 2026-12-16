export function emptyTableEdits() {
  return { patches: new Map(), added: [], removed: new Set() };
}

export function tableEditsPending({ patches, added, removed }) {
  return patches.size + added.length + removed.size > 0;
}

export function createStructureDraft(table) {
  const columns = table?.columns ?? [{ name: "", type: "text" }];
  return {
    name: table?.name ?? "", description: table?.description ?? "",
    columns: columns.map((column, index) => ({
      id: column.id, key: column.id ?? `new-${index}`,
      name: column.name, type: column.type, options: column.options?.join("\n") ?? "",
    })),
    nextKey: columns.length,
  };
}

export function draftOptions(text) {
  return text.split("\n").map(option => option.trim()).filter(Boolean);
}

export function draftColumns(structure) {
  return structure.columns.map(column => ({
    id: column.key, name: column.name.trim(), type: column.type,
    ...(column.type === "choice" ? { options: draftOptions(column.options) } : {}),
  }));
}

// Empty inputs clear a cell. Keep decimals as strings through the entire round trip.
export function cellValue(type, text) {
  if (text === "") return null;
  if (type === "boolean") return text === "true";
  return text;
}

export function patchTableCell(edits, rows, id, columnId, value) {
  const added = edits.added.find(row => row.id === id);
  if (added) {
    added.values[columnId] = value;
    return;
  }
  const row = rows.find(row => row.id === id);
  if (!row || edits.removed.has(id)) return;
  const changes = edits.patches.get(id) ?? {};
  if ((row.values[columnId] ?? null) === value) delete changes[columnId];
  else changes[columnId] = value;
  if (Object.keys(changes).length) edits.patches.set(id, changes);
  else edits.patches.delete(id);
}

export function buildRowChange(page, edits) {
  const { table, rows } = page;
  const actions = [];
  for (const { id, revision } of rows) {
    if (edits.removed.has(id)) {
      actions.push({ kind: "delete", id, revision });
      continue;
    }
    const values = edits.patches.get(id);
    if (values) actions.push({ kind: "update", id, revision, values });
  }
  for (const row of edits.added) actions.push({ kind: "insert", values: row.values });
  return { kind: "rows", tableId: table.id, schemaRevision: table.schemaRevision, actions };
}

// A batch indexes only submitted changes. Its positions need not match the visible grid.
export function rejectedDraftCell(change, cell, { edits, structure }) {
  if (!Number.isSafeInteger(cell?.index) || cell.index < 0 || typeof cell.column !== "string") return;
  if (change.kind === "create") {
    const column = structure.columns.find(item => item.name.trim() === cell.column);
    const row = edits.added[cell.index];
    if (column && row) return { rowId: row.id, columnId: column.key };
    return;
  }
  const action = change.actions?.[cell.index];
  if (action?.kind === "update") return { rowId: action.id, columnId: cell.column };
  if (action?.kind !== "insert") return;
  const position = change.actions.slice(0, cell.index).filter(item => item.kind === "insert").length;
  const row = edits.added[position];
  if (row) return { rowId: row.id, columnId: cell.column };
}

export function buildStructureChange(table, structure, added) {
  const columns = structure.columns.map(({ id, name, type, options }) => ({
    ...(id ? { id } : {}), name: name.trim(), type,
    ...(type === "choice" ? { options: draftOptions(options) } : {}),
  }));
  const details = { name: structure.name.trim(), description: structure.description.trim(), columns };
  if (table) return { kind: "schema", tableId: table.id, expectedRevision: table.revision, ...details };
  const rows = added.map(({ values }) => Object.fromEntries(structure.columns
    .filter(column => Object.hasOwn(values, column.key))
    .map(column => [column.name.trim(), values[column.key]])));
  return { kind: "create", ...details, ...(rows.length ? { rows } : {}) };
}

export function droppedColumnCount(table, structure) {
  if (!table) return 0;
  const retained = new Set(structure.columns.map(column => column.id));
  return table.columns.filter(column => !retained.has(column.id)).length;
}

export function tableRequestId() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (value, index) =>
    ([4, 6, 8, 10].includes(index) ? "-" : "") + value.toString(16).padStart(2, "0")).join("");
}
