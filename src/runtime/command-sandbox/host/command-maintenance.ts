import type { SandboxHostStatus } from "./readiness.js";

const recoverable = new Set([
  "sandbox_helper_update_required", "sandbox_update_verification_pending", "lima_not_running", "wsl_guest_stopped",
]);

type CommandMaintenance<T> = {
  acquire(): Promise<T>;
  autoUpdateEnabled(): Promise<boolean>;
  maintain(): Promise<SandboxHostStatus>;
};

/** A caller can leave a shared update without cancelling it for other commands. */
async function waitForMaintenance(pending: Promise<SandboxHostStatus>, signal?: AbortSignal) {
  if (!signal) return pending;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason); });
  signal.addEventListener("abort", onAbort, {once: true});
  try {
    if (signal.aborted) onAbort();
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Acquire only a verified guest invocation. Dispatch remains entirely with the caller. */
export async function acquireForSandboxCommand<T>(signal: AbortSignal | undefined, ops: CommandMaintenance<T>): Promise<T> {
  signal?.throwIfAborted();
  try {
    return await ops.acquire();
  } catch (original) {
    signal?.throwIfAborted();
    if (!(original instanceof Error) || !recoverable.has(original.message)) throw original;
    let enabled = false;
    try { enabled = await ops.autoUpdateEnabled(); } catch { /* A missing preference grants no authority. */ }
    signal?.throwIfAborted();
    if (enabled !== true) throw original;
    let status: SandboxHostStatus;
    try { status = await waitForMaintenance(ops.maintain(), signal); }
    catch { signal?.throwIfAborted(); throw original; }
    signal?.throwIfAborted();
    if (status.state !== "ready") throw Object.assign(new Error(original.message, {cause: original}), {status});
    return ops.acquire();
  }
}
