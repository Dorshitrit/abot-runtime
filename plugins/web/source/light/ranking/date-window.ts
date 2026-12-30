import { matchesSearchDate } from "../../search-dates.js";
import type { SearchOptions } from "../../search-types.js";
import type { OriginDates } from "../discovery/origin-dates.js";

/** Use UTC days with inclusive bounds. Only the fetched page can establish
 * eligibility. A matching feed or sitemap hint may prioritize a visit. */
export function matchesDateWindow(
  dates: OriginDates,
  options: SearchOptions,
): boolean {
  return matchesSearchDate(dates.publishedAt ?? dates.updatedAt, options);
}
