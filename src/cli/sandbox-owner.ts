import type { Readable, Writable } from "node:stream";
import { readSandboxAutoUpdate, setSandboxAutoUpdate } from "../runtime/command-sandbox/host/auto-update-preference.js";
import { cancelScheduledSandboxAutoUpdate } from "../runtime/command-sandbox/host/automatic-maintenance-scheduler.js";
import { preparationMessages } from "../runtime/command-sandbox/host/preparation-progress.js";
import { describeSandboxHost, readPassiveSandboxPreparation, readSandboxPreparation,
  runAutomaticSandboxMaintenance, setupSandboxHost, updateSandboxHost } from "../runtime/command-sandbox/host/readiness.js";
import { parseWindowsWarmTarget } from "../runtime/command-sandbox/host/wsl-keep-warm.js";
import { sandboxWorkerError } from "../runtime/command-sandbox/host/windows-worker-error.js";
import { relayWindowsSandboxCommand } from "./sandbox-owner-command.js";

async function maintain(update: boolean, diagnostic: Writable) {
  let previous: string | undefined;
  function progress() {
    const state = readSandboxPreparation();
    if (state.state !== "preparing" || state.message === previous) return;
    previous = state.message;
    const phase = Object.entries(preparationMessages).find(([, message]) => message === state.message);
    if (phase) diagnostic.write(`ABOT_PHASE ${phase[0]}\n`);
  }
  const result = update ? updateSandboxHost() : setupSandboxHost();
  progress();
  const timer = setInterval(progress, 300);
  try { return await result; } finally { clearInterval(timer); }
}

async function control(operation: string, diagnostic: Writable) {
  switch (operation) {
    case "setup": return maintain(false, diagnostic);
    case "update": return maintain(true, diagnostic);
    case "status": return describeSandboxHost();
    case "passive": return readPassiveSandboxPreparation();
    case "auto": return await runAutomaticSandboxMaintenance() ?? null;
    case "enable": case "disable":
      await setSandboxAutoUpdate(operation === "enable");
      // The long-lived WSL Runtime owns the newly consented maintenance schedule.
      cancelScheduledSandboxAutoUpdate();
      return readSandboxAutoUpdate();
    case "preference": return readSandboxAutoUpdate();
    default: throw new Error("sandbox_windows_worker_failed");
  }
}

/** Private stdio endpoint for the authenticated, version-matched Windows sandbox owner. */
export async function runWindowsSandboxOwner(
  args: readonly string[], input: Readable = process.stdin, output: Writable = process.stdout, diagnostic: Writable = process.stderr,
): Promise<number> {
  let acknowledged = false;
  const disconnected = () => { /* A disconnected caller has already abandoned this worker's response. */ };
  output.on("error", disconnected);
  diagnostic.on("error", disconnected);
  const reply = (value: unknown) => new Promise<void>((resolve, reject) => {
    output.write(JSON.stringify(value) + "\n", error => error ? reject(error) : resolve());
  });
  try {
    if (process.platform !== "win32" || args.length !== 1) throw new Error("sandbox_windows_worker_failed");
    if (args[0] === "command" || args[0] === "command-warm") {
      await relayWindowsSandboxCommand(input, output, target => {
        const warm = args[0] === "command-warm" ? parseWindowsWarmTarget(target) : undefined;
        acknowledged = true;
        return reply(warm ? {ready: true, warm} : {ready: true});
      });
    } else await reply(await control(args[0], diagnostic));
    return 0;
  } catch (error) {
    // Once stdin/out carry guest frames, failures are conveyed only by a nonzero process exit.
    if (!acknowledged && !output.destroyed) await reply({error: sandboxWorkerError(error)}).catch(() => {});
    return 1;
  } finally {
    output.removeListener("error", disconnected);
    diagnostic.removeListener("error", disconnected);
  }
}
