import { join } from "node:path";
import type { RuntimeConfig } from "../ports.js";
import { projectProtectedRuntimePaths } from "../projects/protected-paths.js";
import { createCommandSandbox } from "./service.js";

export function createConfiguredCommandSandbox(config: RuntimeConfig) {
  if (config.toolSandboxEnabled !== true) return undefined;
  const { paths } = config;
  return createCommandSandbox({
    agentWorkDir: paths.agentWorkDir,
    workspaceDir: paths.workspaceDir,
    stateDir: join(paths.runtimeDir, "command-sandbox"),
    runtimeStateRoot: paths.runtimeDir,
    protectedPaths: projectProtectedRuntimePaths(config),
  });
}
