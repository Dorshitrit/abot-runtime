import { readStringArray } from "../../../../src/plugin-sdk/index.js";
import { WEB_LIMITS } from "../limits.js";
import { parsePublicHttpUrl } from "../network-policy.js";
import { readLightConfig } from "./config.js";

// A custom source list limits this installation's Light search scope.
export function supportsLinkedSearch(apiKey: string, light: unknown): boolean {
  if (apiKey) return false;
  if (light === undefined) return true;
  if (light && typeof light === "object" && "sources" in light) return false;
  try {
    readLightConfig(light);
    return true;
  } catch {
    // Invalid settings must not enable discovery or disable unrelated tools.
    return false;
  }
}

function hasExplicitHttpsAuthority(raw: string): boolean {
  // URL accepts missing slashes, backslashes and hidden control characters.
  // Require an unambiguous destination in the approval as well as on the wire.
  if (/[\\\s\p{Cc}\p{Cf}]/u.test(raw)) return false;
  const authority = /^https:\/\/([^/?#]+)/iu.exec(raw)?.[1];
  if (!authority || authority.endsWith(":")) return false;
  return !/[@%]/u.test(authority);
}

export function normalizeStartUrl(raw: string): string {
  const limit = WEB_LIMITS.searchResultUrlChars;
  if (raw.length > limit || !hasExplicitHttpsAuthority(raw))
    throw new TypeError("Use an absolute public HTTPS start URL.");
  const url = parsePublicHttpUrl(raw);
  if (url.port) throw new TypeError("Use the standard HTTPS port.");
  url.hash = "";
  if (url.href.length > limit)
    throw new TypeError("The normalized start URL is too long.");
  return url.href;
}

export function normalizeStartUrls(value: unknown): readonly string[] {
  const urls = readStringArray(value, {
    name: "startUrls",
    minItems: 1,
    maxItems: 3,
    // Array items in the approval projection are limited to 500 characters.
    maxItemLength: 500,
    trim: false,
  });
  return Object.freeze([...new Set(urls.map(normalizeStartUrl))]);
}
