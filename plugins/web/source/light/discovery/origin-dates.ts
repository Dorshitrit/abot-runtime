import { normalizeSearchTimestamp } from "../../search-dates.js";
import { localName, type MarkupElement } from "./markup-tree.js";

export type OriginDates = Readonly<{
  publishedAt?: string;
  updatedAt?: string;
}>;

const PUBLISHED_METADATA_NAMES = [
  "article:published_time",
  "datepublished",
  "pubdate",
];
const UPDATED_METADATA_NAMES = [
  "article:modified_time",
  "datemodified",
  "lastmod",
];

function declaresMetadataDate(
  element: MarkupElement,
  names: readonly string[],
): boolean {
  if (localName(element) !== "meta") return false;
  const declared = [
    element.attributes.property,
    element.attributes.name,
    element.attributes.itemprop,
  ].flatMap((value) => (value ?? "").toLowerCase().split(/\s+/u));
  return declared.some((name) => names.includes(name));
}

function readMetadataDate(
  elements: readonly MarkupElement[],
  names: readonly string[],
): string | undefined {
  for (const element of elements) {
    if (!declaresMetadataDate(element, names)) continue;
    const date = normalizeSearchTimestamp(element.attributes.content ?? "");
    if (date) return date;
  }
  return undefined;
}

export function readOriginDates(
  elements: readonly MarkupElement[],
): OriginDates {
  const publishedAt = readMetadataDate(elements, PUBLISHED_METADATA_NAMES);
  const updatedAt = readMetadataDate(elements, UPDATED_METADATA_NAMES);
  return Object.freeze({
    ...(publishedAt ? { publishedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  });
}
