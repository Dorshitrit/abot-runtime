import { homedir } from "node:os";
import { openGuestTransport, type GuestTransport } from "../bridge/transport.js";
import { openBridgedWindowsGuestWarm, parseWindowsWarmTarget, type WindowsWarmTarget } from "./wsl-keep-warm.js";
import { sandboxWorkerError } from "./windows-worker-error.js";
import { windowsSandboxWorkerInvocation } from "./wsl-runtime-launcher.js";

/** Read only the handshake, leaving even coalesced guest frames in the original stream. */
function waitForOwner(transport: GuestTransport, signal: AbortSignal): Promise<WindowsWarmTarget | undefined> {
  return new Promise((resolve, reject) => {
    const stream = transport.stdout;
    const line: number[] = [];
    const failed = () => finish(new Error("sandbox_windows_worker_failed"));
    const aborted = () => finish(signal.reason);
    function finish(error?: unknown, target?: WindowsWarmTarget) {
      stream.removeListener("readable", read);
      stream.removeListener("end", failed);
      stream.removeListener("error", failed);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error); else resolve(target);
    }
    function read() {
      let chunk: Buffer | null;
      while ((chunk = stream.read(1)) !== null) {
        if (chunk[0] === 10) {
          try {
            const response = JSON.parse(Buffer.from(line).toString("utf8"));
            if (response?.ready !== true) { finish(new Error(sandboxWorkerError(response?.error))); return; }
            if (Object.keys(response).length === 1) { finish(); return; }
            const target = parseWindowsWarmTarget(response.warm);
            if (Object.keys(response).length !== 2 || !target) { failed(); return; }
            finish(undefined, target);
          } catch { failed(); }
          return;
        }
        if (line.length >= 256) { failed(); return; }
        line.push(chunk[0]);
      }
    }
    stream.on("readable", read);
    stream.once("end", failed);
    stream.once("error", failed);
    signal.addEventListener("abort", aborted, {once: true});
    void transport.closed.then(failed, failed);
    if (signal.aborted) aborted(); else read();
  });
}

export async function acquireWindowsSandboxCommand(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const invocation = await windowsSandboxWorkerInvocation("command-warm");
  signal?.throwIfAborted();
  const transport = openGuestTransport(invocation, invocation.cwd ?? homedir(), 5_000);
  const stop = () => transport.cancel();
  signal?.addEventListener("abort", stop, { once: true });
  async function release() {
    signal?.removeEventListener("abort", stop);
    transport.cancel();
    await transport.closed.catch(() => {});
  }
  try {
    // A command may wait for an already authorized helper update. Honor its execution deadline.
    const target = await waitForOwner(transport, signal ?? AbortSignal.timeout(120_000));
    signal?.throwIfAborted();
    return { transport, release, openWarm: target ? (signal: AbortSignal) => openBridgedWindowsGuestWarm(target, signal) : undefined };
  } catch (error) {
    await release();
    throw error;
  }
}
