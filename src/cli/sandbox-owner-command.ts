import { withWindowsCommandAccess } from "../runtime/local-host/windows-command-access.js";
import { homedir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { openGuestTransport, type GuestTransport } from "../runtime/command-sandbox/bridge/transport.js";
import type { WindowsWarmTarget } from "../runtime/command-sandbox/host/wsl-keep-warm.js";
import { getNativeManagedGuestInvocation } from "../runtime/command-sandbox/host/readiness.js";

/** The Windows owner alone chooses the executable, after taking a lease and verifying its private guest. */
export async function relayWindowsSandboxCommand(
  input: Readable, output: Writable, acknowledge: (target?: WindowsWarmTarget) => Promise<void>,
) {
  const cancelled = new AbortController();
  let guest: GuestTransport | undefined;
  const stop = () => {
    cancelled.abort();
    guest?.cancel();
  };
  // Observe disconnection even before acquisition. No command or workspace bytes are accepted before the handshake.
  input.once("end", stop);
  input.once("close", stop);
  input.once("error", stop);
  output.once("close", stop);
  output.once("error", stop);
  input.on("data", stop);
  try {
    if (input.destroyed || input.readableEnded || output.destroyed) stop();
    const invocation = await withWindowsCommandAccess(() => getNativeManagedGuestInvocation(cancelled.signal), cancelled.signal);
    try {
      cancelled.signal.throwIfAborted();
      guest = openGuestTransport(invocation, homedir());
      await guest.started;
      cancelled.signal.throwIfAborted();
      input.removeListener("data", stop);
      input.pipe(guest.stdin);
      await acknowledge(invocation.warmTarget);
      guest.stdout.pipe(output, { end: false });
      if (await guest.closed !== 0 || cancelled.signal.aborted) throw new Error("sandbox_guest_execution_failed");
    } finally {
      if (guest) {
        input.unpipe(guest.stdin);
        guest.stdout.unpipe(output);
        guest.cancel();
        await guest.closed.catch(() => {});
      }
      await invocation.release();
    }
  } finally {
    input.pause();
    input.removeListener("data", stop);
    input.removeListener("end", stop);
    input.removeListener("close", stop);
    input.removeListener("error", stop);
    output.removeListener("close", stop);
    output.removeListener("error", stop);
  }
}
