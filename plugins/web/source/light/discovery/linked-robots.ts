import type { HtmlRobotsDirectives } from "./html-robots-directives.js";

/** Generic X-Robots-Tag rules augment, never override, robots meta directives. */
export function linkedRobots(
  header: string | string[] | undefined,
): HtmlRobotsDirectives {
  const values = Array.isArray(header) ? header : [header ?? ""];
  const directives = new Set(
    values
      .flatMap((value) => value.toLowerCase().split(","))
      .map((part) => part.trim().replace(/^\*\s*:\s*/u, ""))
      .filter((part) => !part.includes(":"))
      .flatMap((part) => part.split(/\s+/u)),
  );
  const none = directives.has("none");
  return {
    noFollow: none || directives.has("nofollow"),
    noIndex: none || directives.has("noindex"),
  };
}
