import { buildRuntimeModelConfiguration } from "../../runtime/config/builders.js";
import { inspectRuntimeConfigFileWithMeta } from "../../runtime/config/loader.js";
import type { RuntimeConfig } from "../../runtime/ports.js";
import type { LocalRuntimeBackendOptions } from "./contracts.js";

type NoteProfileSource = Pick<RuntimeConfig, "models" | "modelExecutionPolicies">;

/** Read saved profiles without launching a Runtime, starting a runner or changing environment settings. */
function savedProfiles(options: LocalRuntimeBackendOptions): NoteProfileSource {
  const source = inspectRuntimeConfigFileWithMeta(
    options.rootDir ?? process.cwd(), options.configPath ?? process.env.LLM_RUNTIME_CONFIG_FILE,
  );
  const { modelPolicy, executionPolicies } = buildRuntimeModelConfiguration(source.config, { mainConfigPath: source.path });
  return { models: modelPolicy, modelExecutionPolicies: executionPolicies };
}

/** This picker is descriptive only. The runtime checks the selected model and live grant independently. */
export function supervisorNoteProfiles(active: NoteProfileSource | undefined, options: LocalRuntimeBackendOptions) {
  const { models, modelExecutionPolicies } = active ?? savedProfiles(options);
  return Object.entries(models?.profiles ?? {}).flatMap(([id, profile]) => {
    const access = modelExecutionPolicies?.[id];
    if (access?.policy !== "supervisor-worker-v1") return [];
    if (access.tables !== "enabled") return [];
    return [{ id, label: profile.label?.trim() || id }];
  });
}
