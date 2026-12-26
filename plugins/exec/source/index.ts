import { defineRuntimePlugin } from "../../../src/plugin-sdk/index.js";
import { createExecHandlers } from "./handlers.js";
import { readExecSettings } from "./settings.js";
import { EXEC_SHELL, execShell } from "./shell-platform.js";
import { createExecAdapter } from "./validation.js";

const bashExample = `If unsure where you are, use pwd && ls -la. Use > to replace or >> to append. For literal text, quote the opening EOF and close with EOF alone. This starts at cwd='.'.
mkdir -p dir && cat > dir/file <<'EOF'
Literal "$x"
EOF`;

const powerShellExample = `If unsure where you are, use Get-Location and Get-ChildItem -Force. Follow script policy. Child processes end with the shell. For literal text use a single-quoted here-string.
$text = @'
Literal "$x"
'@
Set-Content -LiteralPath file -Value $text -Encoding UTF8`;

function commandGuidance(sandboxed: boolean): string {
  if (sandboxed) {
    return `Use offline Linux Bash. The sandbox copies the work folder. /tmp and $HOME last one call. ${bashExample}`;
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
