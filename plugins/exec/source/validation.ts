import {
  readRequiredString,
  type ToolCallAdapter,
} from "../../../src/plugin-sdk/index.js";
import { ExecPluginError } from "./errors.js";
import { EXEC_COMMAND_MAX_CHARS, EXEC_STDIN_MAX_CHARS } from "./settings.js";

function isExecutableCommand(value: string): boolean {
  if (value.trim().length === 0) return false;
  return !value.includes("\0");
}

export function readExecCommand(value: unknown): string {
  const command = readRequiredString(value, {
    name: "command",
    trim: false,
    maxLength: EXEC_COMMAND_MAX_CHARS,
  });
  if (!isExecutableCommand(command)) {
    throw new ExecPluginError(
      "exec_command_invalid",
      "The command must contain nonempty text without NUL characters.",
    );
  }
  return command;
}

function isExecStdin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > EXEC_STDIN_MAX_CHARS) return false;
  // UTF-8 encoding silently replaces unpaired UTF-16 surrogates.
  return !/[\uD800-\uDFFF]/u.test(value);
}

export function readExecStdin(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (isExecStdin(value)) return value;
  throw new ExecPluginError("exec_stdin_invalid", stdinHint);
}

const stdinHint = `Use up to ${EXEC_STDIN_MAX_CHARS} characters of Unicode text for stdin, or omit it.`;

function isInvalidExecParameter(name: string, value: unknown): boolean {
  if (typeof value !== "string") return true;
  if (value.length === 0) return true;
  if (name === "command") return !isExecutableCommand(value);
  return value.includes("\0");
}

export function withExecDefaults(params: Record<string, unknown>): Record<string, unknown> {
  return Object.hasOwn(params, "cwd") ? params : { ...params, cwd: "." };
}

export function createExecAdapter(sandboxed = false): ToolCallAdapter {
  return {
    ...(sandboxed ? {
      executionBinding: () => ({
        identity: "exec:command-sandbox:v1",
        metadata: { commandSandbox: true, displayTarget: "Sandbox" },
      }),
    } : {}),
    normalizeCall(input) {
      return { ...input, params: withExecDefaults(input.params) };
    },
    validateCall(input) {
      const params = withExecDefaults(input.params);
      if (params.stdin != null && !isExecStdin(params.stdin)) {
        return { error: "invalid params for exec: invalid stdin", repairHint: stdinHint };
      }
      const invalid = ["command", "cwd"].filter((name) =>
        isInvalidExecParameter(name, params[name]),
      );
      if (invalid.length === 0) return null;
      return {
        error: `invalid params for exec: invalid ${invalid.join(", ")}`,
        repairHint:
          "Provide a nonempty command without NUL characters. Omit cwd for the request root or supply an existing directory.",
      };
    },
  };
}
