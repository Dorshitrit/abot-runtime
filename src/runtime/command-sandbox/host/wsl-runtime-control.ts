import { execFile } from "node:child_process";
import type { SandboxHostPreparation, SandboxHostStatus } from "./readiness.js";
import type { ReportPreparation } from "./preparation-progress.js";
import { windowsSandboxWorkerInvocation } from "./wsl-runtime-launcher.js";
import { windowsControlReply, windowsPhase, workerFailure, type WindowsControlOperation, type WindowsSandboxPreference } from "./wsl-runtime-reply.js";

const outputLimit = 16 * 1024;

function observeProgress(report: ReportPreparation) {
  let partial = "";
  return (chunk: Buffer | string) => {
    const lines = (partial + chunk.toString()).split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      const phase = /^ABOT_PHASE ([a-z_]+)\r?$/u.exec(line)?.[1];
      if (phase && windowsPhase(phase)) report(phase);
    }
  };
}

function timeoutFor(operation: WindowsControlOperation): number {
  if (operation === "setup") return 90 * 60_000; // Includes fetching, repacking and importing the Ubuntu image.
  if (operation === "update" || operation === "auto") return 15 * 60_000;
  return 90_000;
}

export function callWindowsSandboxWorker(operation: "status" | "setup" | "update", report?: ReportPreparation): Promise<SandboxHostStatus>;
export function callWindowsSandboxWorker(operation: "passive"): Promise<SandboxHostPreparation>;
export function callWindowsSandboxWorker(operation: "preference" | "enable" | "disable"): Promise<WindowsSandboxPreference>;
export function callWindowsSandboxWorker(operation: "auto", report?: ReportPreparation): Promise<SandboxHostStatus | undefined>;
export async function callWindowsSandboxWorker(operation: WindowsControlOperation, report?: ReportPreparation) {
  const invocation = await windowsSandboxWorkerInvocation(operation, operation === "setup");
  const reply = await new Promise<{stdout: string; failed: boolean}>((resolve, reject) => {
    // One bounded control result on stdout. File and command streams use a separate binary invocation.
    const child = execFile(invocation.file, invocation.args, {
      env: invocation.env, cwd: invocation.cwd, encoding: "utf8", windowsHide: true, maxBuffer: outputLimit,
      timeout: timeoutFor(operation), killSignal: "SIGKILL",
    }, (error, stdout) => {
      if (error && (error.killed || typeof error.code !== "number")) { reject(workerFailure()); return; }
      resolve({stdout, failed: Boolean(error)});
    });
    child.stdin?.end();
    if (report && (operation === "setup" || operation === "update")) child.stderr?.on("data", observeProgress(report));
  }).catch(() => { throw workerFailure(); });
  return windowsControlReply(operation, reply.stdout, reply.failed);
}
