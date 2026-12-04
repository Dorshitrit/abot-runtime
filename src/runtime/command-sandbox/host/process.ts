import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { HostOperationError, reportedHostOsError, type HostOperationFailureReason, type HostOperationStage } from "./operation-diagnostics.js";

export interface HostInvocation { file: string; args: string[]; env: NodeJS.ProcessEnv; cwd?: string }
export const hostHome = () => join(homedir(), ".abot-command-sandbox");
export const limaHome = () => join(hostHome(), "lima");
export const limaName = "abot-sandbox";
export const wslName = "ABot-Sandbox";
export const guestPath = "/usr/local/lib/abot-sandbox/guest.cjs";

export function hostEnvironment(platform = process.platform): NodeJS.ProcessEnv {
  if (platform === "win32") {
    const root = process.env.SystemRoot;
    if (!root || !/^[a-z]:\\windows$/i.test(root)) throw new Error("windows_tools_missing");
    return { SystemRoot: root, WINDIR: root, USERPROFILE: homedir(), LOCALAPPDATA: join(homedir(), "AppData", "Local"),
      TEMP: join(homedir(), "AppData", "Local", "Temp"), PATH: join(root, "System32"), WSL_UTF8: "1" };
  }
  return { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C", XDG_CACHE_HOME: join(hostHome(), "cache"), XDG_CONFIG_HOME: join(hostHome(), "config"), LIMA_HOME: limaHome(), SSH: "/usr/bin/ssh" };
}

export function systemTool(name: "wsl.exe" | "tar.exe" | "reg.exe" | "icacls.exe"): string {
  const { SystemRoot } = hostEnvironment("win32");
  return join(SystemRoot!, "System32", name);
}

function exceedsHostOutputLimit(bytes: number): boolean { return bytes > 1024 * 1024; }

export function runHost(
  invocation: HostInvocation, options: { input?: Buffer; timeout?: number; signal?: AbortSignal; stage?: HostOperationStage } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.file, invocation.args, { env: invocation.env, shell: false, windowsHide: true,
      cwd: invocation.cwd ?? homedir(), stdio: ["pipe", "pipe", "pipe"], signal: options.signal, killSignal: "SIGKILL" });
    const chunks: Buffer[] = [], errors: Buffer[] = [];
    let size = 0, errorBytes = 0;
    let failure: HostOperationFailureReason | undefined;
    function stop(reason: HostOperationFailureReason) {
      if (failure) return;
      failure = reason;
      child.kill("SIGKILL");
    }
    function collectOutput(chunk: Buffer) {
      size += chunk.length;
      if (exceedsHostOutputLimit(size)) { stop("host_output_exceeded"); return; }
      chunks.push(chunk);
    }
    function collectDiagnostic(chunk: Buffer) {
      // stderr used to be ignored. Drain every invocation without imposing a
      // new failure condition; only tagged setup calls retain a bounded sample.
      if (!options.stage || errorBytes >= 64 * 1024) return;
      const sample = Buffer.from(chunk.subarray(0, 64 * 1024 - errorBytes));
      errorBytes += sample.length;
      errors.push(sample);
    }
    const timeout = setTimeout(() => stop("host_operation_timed_out"), options.timeout ?? 15_000);
    child.stdout.on("data", collectOutput);
    child.stderr.on("data", collectDiagnostic);
    child.stdin.on("error", () => { /* A failed child may close its input early. */ });
    child.stdin.end(options.input);
    child.once("error", error => {
      clearTimeout(timeout);
      if (options.signal?.aborted || !options.stage) { reject(error); return; }
      reject(new HostOperationError(options.stage, "host_operation_failed", null, (error as NodeJS.ErrnoException).code));
    });
    child.once("close", code => {
      clearTimeout(timeout);
      if (code === 0 && !failure) {
        const output = Buffer.concat(chunks);
        const utf16Version = options.stage === "wsl_version" && output.includes(0);
        resolve(output.toString(utf16Version ? "utf16le" : "utf8"));
        return;
      }
      const reason = failure ?? "host_operation_failed";
      if (!options.stage) { reject(new Error(reason)); return; }
      reject(new HostOperationError(options.stage, reason, code,
        reportedHostOsError([Buffer.concat(errors), Buffer.concat(chunks)], options.stage)));
    });
  });
}
