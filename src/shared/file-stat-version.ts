import type { BigIntStats } from "node:fs";

/** Detect replacement or mutation using the same host-observed fields before opening and after reading. */
export function fileStatVersion(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");
}
