import { spawn } from "node:child_process";
import { hostEnvironment, systemTool } from "./process.js";
import { scopedArgs } from "./systemd.js";
import { wslIdleWindowProgram } from "./wsl-idle-window.js";
import { interopEnvironment, interopWslExecutable } from "./wsl-runtime-interop.js";

export interface WindowsWarmTarget {
  registration: string;
  /** Digest of the verified guest marker, including its trailing newline. */
  installation: string;
  uid: number;
}

export function parseWindowsWarmTarget(value: unknown): WindowsWarmTarget | undefined {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return;
  const {registration, installation, uid} = value as Partial<WindowsWarmTarget>;
  if (typeof registration !== "string" || !/^\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/iu.test(registration)) return;
  if (typeof installation !== "string" || !/^[a-f0-9]{64}$/u.test(installation)) return;
  if (typeof uid !== "number" || !Number.isSafeInteger(uid) || uid < 1 || uid > 4294967294) return;
  return {registration, installation, uid};
}

export interface WindowsWarmClient {
  renew(): void;
  close(): void;
}

// The second WSL client is opened under command admission, with a private one-byte control pipe.
// EOF lets it go immediately. Only a successful command writes the renewal byte.
function startIdleClient(file: string, env: NodeJS.ProcessEnv, cwd: string | undefined, target: WindowsWarmTarget, signal: AbortSignal): WindowsWarmClient | undefined {
  if (signal.aborted) return;
  const {registration, installation, uid} = target;
  const args = ["--distribution-id", registration, "--user", "abot", "--cd", "/", "--exec",
    ...scopedArgs(uid, ["/usr/bin/python3", "-I", "-c", wslIdleWindowProgram, installation, String(uid)])];
  const client = spawn(file, args, {env, cwd, detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"]});
  client.unref();
  let finished = false;
  function finish(renew: boolean) {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", close);
    client.stdin.end(renew && !signal.aborted ? "1" : undefined);
  }
  function close() { finish(false); }
  client.on("error", close);
  client.stdin.on("error", close);
  client.once("close", close);
  signal.addEventListener("abort", close, {once: true});
  return {renew: () => finish(true), close};
}

export function openWindowsGuestWarm(target: WindowsWarmTarget, signal: AbortSignal): WindowsWarmClient | undefined {
  if (process.platform !== "win32" || !parseWindowsWarmTarget(target)) return;
  return startIdleClient(systemTool("wsl.exe"), hostEnvironment("win32"), undefined, target, signal);
}

// WSL interop waits for the relay's Windows descendants. A separate sibling can outlive the
// command without holding the relay, the project staging directory or the command lease.
export async function openBridgedWindowsGuestWarm(target: WindowsWarmTarget, signal: AbortSignal): Promise<WindowsWarmClient | undefined> {
  if (process.platform !== "linux" || !parseWindowsWarmTarget(target)) return;
  return startIdleClient(await interopWslExecutable(signal), interopEnvironment(), "/", target, signal);
}
