import { AsyncLocalStorage } from "node:async_hooks";
import type { WindowsAccessWorker } from "./windows-access-worker.js";

interface CommandAccess {
  closed: boolean;
  worker?: WindowsAccessWorker;
}

const commandAccess = new AsyncLocalStorage<CommandAccess>();

export function currentWindowsAccessWorker(create: () => WindowsAccessWorker): WindowsAccessWorker | undefined {
  const command = commandAccess.getStore();
  if (!command) return undefined;
  if (command.closed) throw new Error("windows_command_access_closed");
  return command.worker ??= create();
}

// Shared maintenance may outlive the command that requested it.
export function outsideWindowsCommandAccess<T>(operation: () => T): T {
  return commandAccess.exit(operation);
}

export async function withWindowsCommandAccess<T>(
  operation: () => Promise<T>, signal?: AbortSignal, completion?: (result: T) => Promise<unknown>,
): Promise<T> {
  if (process.platform !== "win32") return operation();
  signal?.throwIfAborted();
  const command: CommandAccess = {closed: false};
  function close() {
    signal?.removeEventListener("abort", close);
    command.closed = true;
    command.worker?.close();
  }
  signal?.addEventListener("abort", close, {once: true});
  try {
    const result = await commandAccess.run(command, operation);
    if (completion) void completion(result).then(close, close);
    else close();
    return result;
  } catch (error) {
    close();
    throw error;
  }
}
