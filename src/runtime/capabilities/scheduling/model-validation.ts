import { resolveModelSelection } from "../../model/model-selection.js";
import type { RuntimeConfig } from "../../ports.js";
import { supportsModelReasoningBudget } from "../../../shared/model-reasoning.js";
import { readModelReasoningControlPatch } from "../model-reasoning-controls.js";

export function supportsScheduleReasoning(config: RuntimeConfig, profileId: string): boolean {
  const profile = config.models?.profiles?.[profileId];
  return supportsModelReasoningBudget({
    provider: config.models?.providers?.[profile?.provider ?? ""]?.type ?? "",
    supportsThinking: profile?.supportsThinking,
  });
}

export function scheduleReasoningPatch(
  config: RuntimeConfig,
  profileId: string,
  params: Readonly<Record<string, unknown>>,
) {
  const patch = readModelReasoningControlPatch(params, profileId);
  if (patch.reasoningPreference === undefined) throw new Error("schedule_reasoning_mode_required");
  // A saved override can always be cleared, even after a provider change.
  if (patch.reasoningPreference && !supportsScheduleReasoning(config, profileId))
    throw new Error("reasoning_budget_unsupported");
  return patch;
}

export function requireAvailableScheduleModel(
  config: RuntimeConfig,
  modelProfileId: unknown,
): void {
  if (typeof modelProfileId !== "string") {
    throw new Error("scheduler_model_required");
  }
  const selection = resolveModelSelection({
    agentMode: "reasoning",
    modelPreference: { profileId: modelProfileId },
    modelPolicy: config.models,
  });
  const isSelectedScheduleModel =
    selection.execution.primaryProfileId === modelProfileId;
  if (!isSelectedScheduleModel) {
    throw new Error("scheduler_model_unavailable");
  }
}
