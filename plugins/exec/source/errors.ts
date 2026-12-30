import {
  failureFromError,
  failureResult,
  type ToolImplementationOutput,
} from "../../../src/plugin-sdk/index.js";
import type { ExecTerminationReason, PendingExecExecution } from "./types.js";

export class ExecStdinError extends Error {}

export function terminalExecError(
  reason: ExecTerminationReason | undefined,
  exitCode: number,
  execution: PendingExecExecution,
): { errorCode: string; message: string } {
  switch (reason) {
    case "aborted":
      return { errorCode: "exec_aborted", message: "The exec request was aborted." };
    case "stdin_failed":
      return { errorCode: "exec_stdin_failed", message: "Standard input delivery failed. Check the command's effects before retrying." };
    case "spawn_failed":
      return { errorCode: "exec_spawn_failed", message: "The runtime could not start the configured non-interactive shell." };
    case "sandbox_failed":
      return { errorCode: "exec_sandbox_failed", message: "The sandbox could not finish the command or collect its changes." };
    case "idle_timeout":
      return { errorCode: "exec_idle_timeout", message: `The command produced no output for ${execution.idleTimeoutMs}ms.` };
    case "hard_timeout":
      return { errorCode: "exec_hard_timeout", message: `The command exceeded the ${execution.hardTimeoutMs}ms hard timeout.` };
    default:
      return { errorCode: "non_zero_exit", message: `The command exited with code ${exitCode}.` };
  }
}

export class ExecPluginError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ExecPluginError";
    this.code = code;
  }
}

export function execFailureFromError(
  error: unknown,
  operation: "exec" | "exec_wait" | "exec_cancel",
): ToolImplementationOutput {
  if (error instanceof ExecPluginError) {
    return failureResult({
      errorCode: error.code,
      message: error.message,
      content: `${operation} failed: ${error.message}`,
    });
  }
  return failureFromError(error, {
    fallbackCode: `${operation}_failed`,
    fallbackMessage: `${operation} failed without a safe diagnostic.`,
    operation,
  });
}
