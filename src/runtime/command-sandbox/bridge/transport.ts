import { spawn } from "node:child_process";

export type GuestLauncher = { file: string; args: readonly string[]; env: NodeJS.ProcessEnv };

/** Attach lifetime and error handling at spawn, including while the caller is preparing its workspace. */
export function openGuestTransport(invocation: GuestLauncher, cwd: string, exitGraceMs = 0) {
  const child = spawn(invocation.file, invocation.args, {
    env: invocation.env, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
  });
  let killTimer: NodeJS.Timeout | undefined;
  let cancelled = false;
  const started = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => { clearTimeout(killTimer); resolve(code); });
  });
  // Acquisition may fail or be cancelled before the protocol consumer attaches.
  void started.catch(() => {});
  void closed.catch(() => {});
  child.stdout.on("error", () => { /* A later reader observes the stored error if the owner disconnects during staging. */ });
  child.stderr.resume();
  child.stdin.on("error", () => { /* Writes and process close report transport failure. */ });
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    child.stdin.destroy();
    // Discard pending output so a backpressured downstream cannot keep the child close event or lease pending.
    child.stdout.destroy();
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    if (exitGraceMs && child.exitCode === null && child.signalCode === null) {
      // A Windows owner first observes EOF, stops the inner guest and releases its command lease.
      killTimer = setTimeout(kill, exitGraceMs);
      killTimer.unref();
    } else kill();
  }
  return { stdin: child.stdin, stdout: child.stdout, started, closed, cancel };
}

export type GuestTransport = ReturnType<typeof openGuestTransport>;
