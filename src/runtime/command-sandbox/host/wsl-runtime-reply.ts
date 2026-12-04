import type { SandboxHostPreparation, SandboxHostStatus } from "./readiness.js";
import { preparationMessages } from "./preparation-progress.js";
import { sandboxWorkerError } from "./windows-worker-error.js";

export type WindowsControlOperation = "status" | "setup" | "update" | "passive" | "preference" | "enable" | "disable" | "auto";
export type WindowsSandboxPreference = {available: boolean; enabled: boolean};
type ControlResult = SandboxHostStatus | SandboxHostPreparation | WindowsSandboxPreference | undefined;

export const workerFailure = () => new Error("sandbox_windows_worker_failed");

function record(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

function windowsStatus(value: unknown): SandboxHostStatus {
  if (!record(value, ["platform", "state", "message", "wslInstallGuide", "updateAvailable", "busy"]) ||
      value.platform !== "win32" || (value.state !== "ready" && value.state !== "setup_required" && value.state !== "unavailable") ||
      typeof value.message !== "string" || !value.message.trim() || value.message.length > 1024 ||
      /[\u0000-\u001f\u007f/\\]/u.test(value.message)) throw workerFailure();
  for (const key of ["wslInstallGuide", "updateAvailable", "busy"]) {
    if (key in value && (value[key] !== true || value.state !== "setup_required")) throw workerFailure();
  }
  return {platform: "linux", windowsSandboxFromWsl: true, state: value.state, message: value.message,
    ...(value.wslInstallGuide ? {wslInstallGuide: true} : {}),
    ...(value.updateAvailable ? {updateAvailable: true} : {}), ...(value.busy ? {busy: true} : {})};
}

export function windowsPhase(phase: string): phase is keyof typeof preparationMessages {
  return Object.hasOwn(preparationMessages, phase) &&
    (phase === "check" || phase === "update" || phase === "verify" || phase.startsWith("wsl_"));
}
const phaseMessages = new Set<string>(Object.entries(preparationMessages).filter(([phase]) => windowsPhase(phase)).map(([, message]) => message));

function preparation(value: unknown): SandboxHostPreparation {
  if (!record(value, ["state", "status", "message", "operation", "finishedAt"])) throw workerFailure();
  if (value.state === "idle" && record(value, ["state"])) return {state: "idle"};
  if ("operation" in value && value.operation !== "update") throw workerFailure();
  const update = value.operation === "update" ? {operation: "update" as const} : {};
  if (value.state === "preparing" && record(value, ["state", "message", "operation"]) &&
      typeof value.message === "string" && phaseMessages.has(value.message)) {
    return {state: "preparing", message: value.message, ...update};
  }
  if (typeof value.finishedAt !== "number" || !Number.isSafeInteger(value.finishedAt) || value.finishedAt < 0) throw workerFailure();
  if (value.state === "finished" && record(value, ["state", "status", "finishedAt", "operation"])) {
    return {state: "finished", finishedAt: value.finishedAt, status: windowsStatus(value.status), ...update};
  }
  if (value.state === "checked" && record(value, ["state", "status", "finishedAt"])) {
    return {state: "checked", finishedAt: value.finishedAt, status: windowsStatus(value.status)};
  }
  throw workerFailure();
}

export function windowsControlReply(op: WindowsControlOperation, line: string, failed: boolean): ControlResult {
  let value: unknown;
  try { value = JSON.parse(line); }
  catch { throw workerFailure(); }
  if (failed) {
    throw new Error(sandboxWorkerError(record(value, ["error"]) ? value.error : undefined));
  }
  if (op === "passive") return preparation(value);
  if (op === "preference" || op === "enable" || op === "disable") {
    if (!record(value, ["available", "enabled"]) || typeof value.available !== "boolean" || typeof value.enabled !== "boolean" ||
        (!value.available && value.enabled)) throw workerFailure();
    return {available: value.available, enabled: value.enabled};
  }
  if (op === "auto" && value === null) return undefined;
  return windowsStatus(value);
}
