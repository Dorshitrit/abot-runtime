import { isRecord } from "../../validation/strict-record.js";

/** Only edit table-owned envelope fields on a fresh decode. Cell names and values are user data. */
function tableObject(text: string) {
  if (!text.startsWith("{")) return;
  try {
    const decoded: unknown = JSON.parse(text);
    return isRecord(decoded) ? decoded : undefined;
  } catch {
    return;
  }
}

function omitEntryHandles(entries: unknown, key: "row" | "item"): boolean {
  if (!Array.isArray(entries)) return false;
  let removed = false;
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry[key] !== "string") continue;
    delete entry[key];
    removed = true;
  }
  return removed;
}

/** Pages expose temporary row and Trash handles only to their producing request. */
function historicalPage(text: string): string {
  const page = tableObject(text);
  if (!page) return text;
  const rows = omitEntryHandles(page.rows, "row");
  const trash = omitEntryHandles(page.items, "item");
  return rows || trash ? JSON.stringify(page) : text;
}

/** The argumentsJson target can echo those handles on subsequent reads and changes. */
function historicalTarget(text: string): string {
  const args = tableObject(text);
  if (!args) return text;
  const updates = omitEntryHandles(args.update, "row");
  const hasRow = typeof args.row === "string";
  const hasItem = typeof args.item === "string";
  const hasDeletions = Array.isArray(args.delete);
  if (!updates && !hasRow && !hasItem && !hasDeletions) return text;
  if (hasRow) delete args.row;
  if (hasItem) delete args.item;
  if (hasDeletions) delete args.delete;
  return JSON.stringify(args);
}

export const tableHistoryProjection = { content: historicalPage, target: historicalTarget };
