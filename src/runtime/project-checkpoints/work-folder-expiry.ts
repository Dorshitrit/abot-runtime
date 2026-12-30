import { traceDebug } from "../observability/debug-logger.js";
import { pruneWorkFolderCheckpoints } from "./work-folder.js";

const day = 24 * 60 * 60 * 1000;

/** Reads and writes enforce the deadline too. Release disk space even when the user never opens Restore. */
export function workFolderExpiry(runtimeDir: string) {
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let run: symbol | undefined;

  async function sweep(owner: symbol) {
    const now = Date.now();
    let next: number;
    try {
      next = await pruneWorkFolderCheckpoints(runtimeDir) ?? now + day;
    } catch {
      traceDebug("runtime.checkpoints", "work_folder.cleanup_failed", {});
      next = now + 60 * 60 * 1000;
    }
    if (run === owner) {
      timer = setTimeout(() => { active = sweep(owner); }, Math.max(1, Math.min(day, next - Date.now()))).unref();
    }
  }

  return {
    start() {
      if (!run) {
        run = Symbol();
        active = sweep(run);
      }
      return active;
    },
    async stop() {
      run = undefined;
      clearTimeout(timer);
      await active;
    },
  };
}
