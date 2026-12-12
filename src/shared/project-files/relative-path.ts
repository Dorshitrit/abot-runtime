import { isAbsolute } from "node:path";

export function isProjectRelativePath(path: string): boolean {
  if (!path || isAbsolute(path) || path.includes("\0") || path.includes("\\")) return false;
  if (path.split("/").some((part) => part === ".." || part === "." || !part)) return false;
  return !/^[A-Za-z]:/u.test(path);
}
