import { join } from "node:path";
import { withFileLock } from "../../adapters/long-term-memory/file-lock.js";
import { assertHostDirectory } from "./ownership.js";

export async function withSandboxSetupLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  await assertHostDirectory(directory, true);
  try {
    return await withFileLock(join(directory, ".setup-lock"), operation, { waitMs: 300, retryDelayMs: 75 });
  } catch (error) {
    if ((error as Error).message === "long_term_memory_store_lock_timeout") throw new Error("sandbox_setup_busy");
    throw error;
  }
}
