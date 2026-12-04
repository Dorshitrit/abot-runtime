import { mkdtemp, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isLocalRuntimeProcessAlive } from "../../local-host/endpoint.js";
import { withSandboxSetupLock } from "./setup-lock.js";

const commandPrefix = ".active-command-";

/** Register under the same lock as maintenance; independent commands can run concurrently. */
export async function registerSandboxCommand(directory: string, wait?: {signal?: AbortSignal; canWait(): Promise<boolean>}) {
  const deadline = wait?.signal ?? AbortSignal.timeout(120_000);
  for (;;) {
    deadline.throwIfAborted();
    try {
      const lease = await withSandboxSetupLock(directory, () => mkdtemp(join(directory, commandPrefix + process.pid + "-")));
      return () => rmdir(lease);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "sandbox_setup_busy" || !wait || !await wait.canWait()) throw error;
      await delay(250, undefined, {signal: deadline});
    }
  }
}

/** The caller keeps the setup lock until maintenance and verification finish. */
export async function assertSandboxCommandsIdle(directory: string): Promise<void> {
  for (const item of await readdir(directory, {withFileTypes: true})) {
    if (!item.name.startsWith(commandPrefix)) continue;
    const owner = /^\.active-command-([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/u.exec(item.name);
    if (!item.isDirectory() || !owner || isLocalRuntimeProcessAlive(Number(owner[1])))
      throw new Error("sandbox_commands_active");
    // An abandoned lease is empty. Refuse to remove unexpected contents.
    await rmdir(join(directory, item.name));
  }
}
