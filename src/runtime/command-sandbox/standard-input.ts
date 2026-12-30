/** Bound raw UTF-8 at both ends of the guest bridge, independently of plugin limits. */
export function isSandboxStdin(value: unknown): value is string {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 128 * 1024) return false;
  return !/[\uD800-\uDFFF]/u.test(value);
}
