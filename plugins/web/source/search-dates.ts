import type { SearchOptions } from "./search-types.js";

const ISO_DATE =
  /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/u;

export function normalizeSearchTimestamp(raw: string): string | undefined {
  const value = raw.trim();
  if (value.length > 100) return undefined;
  const match = value.match(ISO_DATE);
  if (!match) return undefined;
  const dateOnly = match[1]!;
  const calendarTimestamp = Date.parse(`${dateOnly}T00:00:00.000Z`);
  if (!Number.isFinite(calendarTimestamp)) return undefined;
  if (new Date(calendarTimestamp).toISOString().slice(0, 10) !== dateOnly)
    return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : undefined;
}

/** Inclusive UTC calendar days. A requested range requires a known date. */
export function matchesSearchDate(
  normalized: string | undefined,
  options: SearchOptions,
): boolean {
  if (!options.from && !options.to) return true;
  if (!normalized) return false;
  const day = normalized.slice(0, 10);
  if (options.from && day < options.from) return false;
  if (options.to && day > options.to) return false;
  return true;
}
