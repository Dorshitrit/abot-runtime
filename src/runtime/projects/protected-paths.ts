import type { RuntimeConfig } from "../ports.js";

/** Configured private paths that can live outside the environment's runtime directory. */
export function projectProtectedRuntimePaths(config: RuntimeConfig): readonly string[] {
  const { paths } = config;
  return [
    paths.sessionsDir,
    paths.attachmentsDir,
    paths.compiledDir,
    paths.sharedDir,
    paths.traceFile,
    config.requestRunner.configPath,
    ...(config.sandboxProtectedConfigPaths ?? []),
  ];
}
