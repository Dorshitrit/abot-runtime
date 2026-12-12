import { constants, type BigIntStats } from "node:fs";
import { open, readFile, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { workspaceLimits } from "../workspace/contracts.js";

// Evidence is optional. Leave descriptors for bubblewrap, child pipes and the final tree scan.
async function descriptorBudget(): Promise<number> {
  const maximumTracked = workspaceLimits.files;
  if (process.platform !== "linux") return maximumTracked;
  try {
    const [limits, active] = await Promise.all([readFile("/proc/self/limits", "utf8"), readdir("/proc/self/fd")]);
    const soft = /^Max open files\s+(\d+|unlimited)\s+/mu.exec(limits)?.[1];
    if (soft === "unlimited") return maximumTracked;
    return soft ? Math.max(0, Math.min(maximumTracked, Number(soft) - active.length - 64)) : 0;
  } catch { return 0; }
}

function inodeKey(stat: BigIntStats) {
  return stat.dev + ":" + stat.ino;
}

/** Held guest copies keep their identities from being reused until the quiescent scan completes. */
export async function trackGuestProjectFiles(directory: string, paths: Iterable<string>, signal: AbortSignal) {
  const handles = new Map<string, FileHandle>();
  const originalPaths = new Map<string, string>();
  async function close() {
    await Promise.all(Array.from(handles.values(), handle => handle.close()));
    handles.clear();
    originalPaths.clear();
  }
  try {
    const budget = await descriptorBudget();
    for (const path of paths) {
      signal.throwIfAborted();
      if (handles.size >= budget) break;
      const handle = await open(join(directory, path), constants.O_RDONLY | constants.O_NOFOLLOW);
      handles.set(path, handle);
      const stat = await handle.stat({bigint: true});
      if (stat.isFile() && stat.nlink === 1n) originalPaths.set(inodeKey(stat), path);
    }
  } catch {
    await close();
    signal.throwIfAborted();
  }
  return {
    close,
    renamedFrom(path: string, stat: BigIntStats) {
      if (stat.nlink !== 1n) return;
      const original = originalPaths.get(inodeKey(stat));
      if (original !== path) return original;
    },
    async removed(path: string) {
      const handle = handles.get(path);
      if (!handle) return false;
      const stat = await handle.stat({bigint: true}).catch(() => undefined);
      return stat !== undefined && stat.nlink === 0n && originalPaths.get(inodeKey(stat)) === path;
    },
  };
}

export type GuestProjectFileTracking = Awaited<ReturnType<typeof trackGuestProjectFiles>>;
