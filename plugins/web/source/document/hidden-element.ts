const NON_CONTENT = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "template",
  "canvas",
  "iframe",
  "object",
]);

type Attributes = Readonly<Record<string, string>>;

export function hiddenElement(name: string, attributes: Attributes): boolean {
  if (NON_CONTENT.has(name)) return true;
  if (Object.hasOwn(attributes, "hidden")) return true;
  if (attributes["aria-hidden"]?.toLowerCase() === "true") return true;
  return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/iu.test(
    attributes.style ?? "",
  );
}
