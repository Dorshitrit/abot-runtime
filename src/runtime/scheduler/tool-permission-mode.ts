import type { ToolPermissionMode } from "../../capabilities/tool-permission-mode.js";
import { SchedulerValidationError } from "./validation-error.js";

export type SchedulerToolPermissionMode = ToolPermissionMode;

export function isSchedulerToolPermissionMode(
  value: unknown,
): value is SchedulerToolPermissionMode {
  if (value === "ask") return true;
  if (value === "full_access") return true;
  return value === "full_plus";
}

/** Omitted create inputs and legacy runs use Full. Never infer from a later session. */
export function requireSchedulerToolPermissionMode(
  value: unknown,
): SchedulerToolPermissionMode {
  if (value === undefined) return "full_access";
  if (isSchedulerToolPermissionMode(value)) return value;
  throw new SchedulerValidationError(
    "scheduler_invalid_job",
    "toolPermissionMode must be ask, full_access or full_plus",
  );
}
