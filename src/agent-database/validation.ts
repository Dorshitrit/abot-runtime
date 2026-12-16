import { TableError, type Cell, type Column, type ColumnType, type Fields } from "./contracts.js";
import { parseDecimal } from "./decimal.js";

const columnTypes = new Set<string>(["text", "number", "date", "boolean", "choice"]);

export function fields(input: unknown, allowed: readonly string[]): Fields {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TableError("invalid_object", "Expected an object.");
  }
  const unknown = Object.keys(input).find(key => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new TableError("unknown_field", "Unknown field “" + unknown.slice(0, 120) + "”.");
  }
  return input as Fields;
}

export function text(input: unknown, field: string, limit: number): string {
  if (typeof input !== "string" || input.length > limit) {
    throw new TableError("invalid_text", field + " must be text up to " + limit + " characters.");
  }
  return input;
}

export function identifier(input: unknown): string {
  const id = text(input, "Identifier", 128);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) throw new TableError("invalid_id", "Invalid identifier.");
  return id;
}

export function label(input: unknown): string {
  const name = text(input, "Name", 120).trim();
  if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new TableError("invalid_name", "Enter a name on one line.");
  return name;
}

export function nameKey(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

export function uniqueNames(names: readonly string[]): void {
  if (new Set(names.map(nameKey)).size !== names.length) {
    throw new TableError("duplicate_name", "That name is already in use. Choose another name.", 409);
  }
}

export function expectRevision(expected: unknown, current: number): void {
  if (expected !== current) {
    throw new TableError("revision_conflict", "This data changed. Reload it before saving your edits.", 409);
  }
}

export function list(input: unknown, what: string, min: number, max: number): unknown[] {
  if (!Array.isArray(input) || input.length < min || input.length > max) {
    throw new TableError("invalid_list", what + " must contain " + min + " to " + max + " items.");
  }
  return input;
}

export function columnDefinition(input: Fields, id: string): Column {
  const name = label(input.name);
  const type = input.type;
  if (typeof type !== "string" || !columnTypes.has(type)) {
    throw new TableError("invalid_type", "Choose a supported type for “" + name + "”.");
  }
  if (type === "choice") {
    const options = list(input.options, "Choices", 1, 128).map(label);
    uniqueNames(options);
    return { id, name, type, options };
  }
  if (input.options !== undefined) throw new TableError("unexpected_options", "Only choice columns can have options.");
  return { id, name, type: type as ColumnType };
}

function isCalendarDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith("0000")) return false;
  const day = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function cellValue(column: Column, raw: unknown): Cell {
  if (raw === null) return null;
  if (column.type === "text") return text(raw, "Text", 65_536);
  if (column.type === "boolean" && typeof raw === "boolean") return raw;
  if (column.type === "date" && isCalendarDay(raw)) return raw;
  if (column.type === "choice" && typeof raw === "string" && column.options?.includes(raw)) return raw;
  if (column.type === "number" && typeof raw === "string") return parseDecimal(raw);
  throw new TableError("invalid_value", "Expected a valid " + column.type + " value.");
}

export function atField<T>(where: string, check: () => T, cell?: TableError["cell"]): T {
  try { return check(); }
  catch (error) {
    if (!(error instanceof TableError)) throw error;
    throw new TableError(error.code, where + " — " + error.message, error.status, error.cell ?? cell);
  }
}
