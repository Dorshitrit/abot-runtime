import { defineRuntimePlugin } from "../../../src/plugin-sdk/index.js";
import { createExecHandlers } from "./handlers.js";
import { readExecSettings } from "./settings.js";
import { createExecAdapter } from "./validation.js";

const isolatedCommand =
  "Run requested terminal work in Linux Bash offline. Use cwd '.' for the filtered project copy or private session workspace. Write output files relative to cwd. The receipt identifies project writes, pending changes or downloadable session files.";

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
