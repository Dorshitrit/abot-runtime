import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { isLocalRuntimeProcessAlive } from "../local-host/endpoint.js";
import { ensurePrivateRuntimeDirectory } from "../local-host/private-directory.js";

/** Share a fixed staging budget across Runtime and Companion processes using this state directory. */
export async function reserveCommandStaging(stateDir: string, signal: AbortSignal) {
  await ensurePrivateRuntimeDirectory(stateDir);
  const parent = join(stateDir, "staging");
  await ensurePrivateRuntimeDirectory(parent);
  return withFileLock(join(parent, ".lock"), async () => {
    let active = 0;
    for (const entry of await readdir(parent, {withFileTypes: true})) {
      const match = /^command-([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/u.exec(entry.name);
      if (!match || !entry.isDirectory()) continue;
      if (isLocalRuntimeProcessAlive(Number(match[1]))) ++active;
      else await rm(join(parent, entry.name), {recursive: true, force: true});
    }
    signal.throwIfAborted();
    if (active >= 2) throw new Error("sandbox_preparation_busy");
    // Commands only receive serialized inputs. They cannot access this host directory.
    return mkdtemp(join(parent, "command-" + process.pid + "-"));
  }, {waitMs: 5000});
}
