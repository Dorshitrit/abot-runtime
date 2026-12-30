import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { execShell } from "./shell-platform.js";
import { windowsExecLaunch } from "./windows-shell-bootstrap.js";

export type ExecChild = ChildProcessByStdio<
  Writable | null,
  Readable,
  Readable
>;

export function spawnExecShell(command: string, cwd: string, stdin?: string): ExecChild {
  if (process.platform === "win32") return spawnWindowsShell(command, cwd, stdin);
  const options = { cwd, detached: true };
  if (stdin === undefined)
    return spawn(execShell(), ["-lc", command], { ...options, stdio: ["ignore", "pipe", "pipe"] });
  const child = spawn(execShell(), ["-lc", command], { ...options, stdio: "pipe" });
  sendExecInput(child, stdin);
  return child;
}

// A command may exit normally without consuming all of its input.
export function execInputFailed(error: NodeJS.ErrnoException | null | undefined): boolean {
  return Boolean(error && error.code !== "EPIPE" && error.code !== "ECONNRESET");
}

function sendExecInput(child: ChildProcessByStdio<Writable, Readable, Readable>, input: string | Buffer): void {
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (execInputFailed(error) && child.exitCode === null && child.signalCode === null)
      killExecProcessTree(child);
  });
  child.stdin.end(input);
}

function spawnWindowsShell(command: string, cwd: string, stdin?: string): ExecChild {
  const { bootstrap, input } = windowsExecLaunch(command, stdin);
  const child = spawn(
    execShell(),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(bootstrap, "utf16le").toString("base64"),
    ],
    { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  sendExecInput(child, input);
  return child;
}

export function killExecProcessTree(child: ExecChild): void {
  if (process.platform === "win32") {
    // The Job Object closes with its owning shell and terminates its descendants.
    child.kill("SIGKILL");
    return;
  }
  if (typeof child.pid === "number") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Preserve the existing Unix best-effort direct-child fallback.
    }
  }
  child.kill("SIGKILL");
}
