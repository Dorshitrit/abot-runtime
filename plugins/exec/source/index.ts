import { defineRuntimePlugin } from "../../../src/plugin-sdk/index.js";
import { createExecHandlers } from "./handlers.js";
import { readExecSettings } from "./settings.js";
import { EXEC_SHELL, execShell } from "./shell-platform.js";
import { createExecAdapter } from "./validation.js";

const bashExample = "Use pwd && ls -la to locate files. With text in stdin, use cat >> file to append or cat > file to replace.";

const powerShellExample = "Use Get-Location and Get-ChildItem -Force to locate files. Follow script policy. Child processes end with the shell. Read stdin with [Console]::In.ReadToEnd().";

function commandGuidance(sandboxed: boolean): string {
  if (sandboxed) {
    return `Use offline Linux Bash, node and npm. Check other tools with command -v. The sandbox copies the work folder. /tmp and $HOME last one call. ${bashExample}`;
  }
  return execShell() === EXEC_SHELL
    ? `Run in Bash as the host user. ${bashExample}`
    : `Run in Windows PowerShell as the host user. ${powerShellExample}`;
}

export default defineRuntimePlugin((context) => ({
  handlers: createExecHandlers(context, readExecSettings(context.config)),
  prepareRequest: async (modules, preparation) => {
    const handlers = preparation?.requestState
      ? createExecHandlers(context, readExecSettings(context.config), preparation)
      : undefined;
    const guidance = commandGuidance(Boolean(context.commandSandbox));
    return modules.map((module) => {
      const active = handlers
        ? { ...module, implementation: handlers[module.definition.name as keyof typeof handlers] }
        : module;
      if (module.definition.name !== "exec") return active;
      return {
        ...active,
        normalInvocation: {
          ...active.normalInvocation,
          operations: active.normalInvocation.operations.map((operation) => ({
            ...operation,
            summary: `${operation.summary} ${guidance}`,
          })),
        },
      };
    });
  },
  adapters: { exec: createExecAdapter(Boolean(context.commandSandbox)) },
}));
