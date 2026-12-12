import { defineRuntimePlugin } from "../../../src/plugin-sdk/index.js";
import { createExecHandlers } from "./handlers.js";
import { readExecSettings } from "./settings.js";
import { createExecAdapter } from "./validation.js";

const isolatedCommand =
  "Run terminal work offline in Linux Bash. Set cwd relative to the selected project or agent work folder. '.' means the root. Use an existing subfolder as cwd and write command paths relative to it. Files and directories sync back after each command, even on a nonzero exit. Check the receipt for exclusions or temporary storage.";

export default defineRuntimePlugin((context) => ({
  handlers: createExecHandlers(context, readExecSettings(context.config)),
  prepareRequest: async (modules, preparation) => {
    const handlers = preparation?.requestState
      ? createExecHandlers(context, readExecSettings(context.config), preparation)
      : undefined;
    if (!handlers && !context.commandSandbox) return modules;
    return modules.map(module => {
      const active = handlers ? {...module, implementation: handlers[module.definition.name as keyof typeof handlers]} : module;
      if (!context.commandSandbox || module.definition.name !== "exec") return active;
      return {
        ...active,
        normalInvocation: {
          ...active.normalInvocation,
          operations: active.normalInvocation.operations.map(operation => ({...operation, summary: isolatedCommand})),
        },
      };
    });
  },
  adapters: { exec: createExecAdapter(Boolean(context.commandSandbox)) },
}));
