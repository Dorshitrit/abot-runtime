import { readStringArray } from "../../../src/plugin-sdk/index.js";
import { normalizeSearchTimestamp } from "./search-dates.js";
import type { SearchOptions } from "./search-types.js";

export function matchesSearchDomain(
  url: string,
  options: SearchOptions,
): boolean {
  const hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  const matches = (domain: string) =>
    hostname === domain || hostname.endsWith("." + domain);
  if (options.excludeDomains?.some(matches)) return false;
  return (
    !options.includeDomains?.length || options.includeDomains.some(matches)
  );
}

function readDomains(
  value: unknown,
  name: string,
): readonly string[] | undefined {
  if (value == null) return;
  return readStringArray(value, {
    name,
    minItems: 1,
    maxItems: 5,
    maxItemLength: 253,
  }).map((raw) => {
    const domain = raw.toLowerCase();
    if (
      !domain.includes(".") ||
      domain
        .split(".")
        .some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      throw new TypeError("Use bare domain names, without paths or protocols.");
    return domain;
  });
}

function readDate(value: unknown): string | undefined {
  if (value == null) return;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\d$/.test(value) ||
    !normalizeSearchTimestamp(value)
  )
    throw new TypeError("Use a valid YYYY-MM-DD date.");
  return value;
}

function locale(value: unknown, language: boolean): string | undefined {
  if (value == null) return;
  const pattern = language
    ? /^[a-z]{2,3}(?:-[a-z]{2,4})?$/i
    : /^(?:[a-z]{2}|all)$/i;
  if (typeof value !== "string" || !pattern.test(value))
    throw new TypeError("Invalid language or country code.");
  return language ? value.toLowerCase() : value.toUpperCase();
}

export function readSearchOptions(
  params: Record<string, unknown>,
): SearchOptions {
  const from = readDate(params.from);
  const to = readDate(params.to);
  if (from && to && from > to)
    throw new TypeError("Start date must precede end date.");
  const page = params.page ?? 0;
  if (
    !Number.isInteger(page) ||
    typeof page !== "number" ||
    page < 0 ||
    page > 9
  )
    throw new TypeError("Page must be between 0 and 9.");
  const includeDomains = readDomains(params.includeDomains, "includeDomains");
  const excludeDomains = readDomains(params.excludeDomains, "excludeDomains");
  return {
    from,
    to,
    page,
    includeDomains,
    excludeDomains,
    language: locale(params.language, true),
    country: locale(params.country, false),
  };
}
