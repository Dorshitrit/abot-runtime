import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { isLocalRuntimeProcessAlive } from "../local-host/endpoint.js";
import { ensurePrivateRuntimeDirectory } from "../local-host/private-directory.js";

const stagingSlots = 2;
// A batch must return control even if both owners are long-running commands.
// Share the existing lock wait budget across all capacity checks.
const stagingWaitMs = 5_000;

function remainingStagingWait(deadline: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new Error("sandbox_preparation_busy");
  return remaining;
}

/** Test capacity and claim a directory atomically across Runtime and Companion. */
function tryReserveStaging(parent: string, signal: AbortSignal, deadline: number) {
  return withFileLock(join(parent, ".lock"), async () => {
    signal.throwIfAborted();
    let active = 0;
    for (const entry of await readdir(parent, {withFileTypes: true})) {
      const match = /^command-([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/u.exec(entry.name);
      if (!match || !entry.isDirectory()) continue;
      if (isLocalRuntimeProcessAlive(Number(match[1]))) ++active;
      else await rm(join(parent, entry.name), {recursive: true, force: true});
    }
    remainingStagingWait(deadline, signal);
    if (active >= stagingSlots) return undefined;
    // Commands only receive serialized inputs. They cannot access this host directory.
    return mkdtemp(join(parent, "command-" + process.pid + "-"));
  }, {waitMs: remainingStagingWait(deadline, signal)}).catch((error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof Error && error.message === "long_term_memory_store_lock_timeout")
      throw new Error("sandbox_preparation_busy");
    throw error;
  });
}

/** Only wait for capacity before dispatch, outside the lock and within the command deadline. */
export async function reserveCommandStaging(stateDir: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  await ensurePrivateRuntimeDirectory(stateDir);
  const parent = join(stateDir, "staging");
  await ensurePrivateRuntimeDirectory(parent);
  const deadline = performance.now() + stagingWaitMs;
  for (;;) {
    const directory = await tryReserveStaging(parent, signal, deadline);
    if (directory) return directory;
    await delay(Math.min(100, remainingStagingWait(deadline, signal)), undefined, {signal});
  }
}
