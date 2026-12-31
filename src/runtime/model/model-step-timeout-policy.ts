import { runnerTimeoutForProvider } from "../../model-gateway/policy/provider-step-timeouts.js";
import type {
  ModelGatewayPolicyConfig,
  ModelGatewayProfileConfig,
  ModelPreference,
} from "../../model-gateway/types.js";
import { resolveEffectiveInvocationProfile } from "../../shared/invocation-profile-selection.js";
import type { ModelStep } from "../../shared/model-steps.js";

export type ResolvedModelStepTimeout = Readonly<{
  timeoutMs: number;
  reasoningLimitMs?: number;
  source: "runner" | "model_calibration";
  selectedProfileId?: string;
  calibrationSlotId?: string;
}>;

function resolveConfiguredProfile(
  profileId: string,
  policy?: ModelGatewayPolicyConfig,
): ModelGatewayProfileConfig | undefined {
  return policy?.profiles?.[profileId];
}

/** Resolves a model-specific step timeout without changing model selection. */
export function resolveModelStepTimeout(params: {
  modelStep: ModelStep;
  fallbackTimeoutMs: number;
  providerTimeoutsMs?: Readonly<Record<string, number>>;
  reasoningTimeoutsMs?: Readonly<Record<string, number>>;
  modelPreference?: ModelPreference;
  modelPolicy?: ModelGatewayPolicyConfig;
}): ResolvedModelStepTimeout {
  const selected = resolveEffectiveInvocationProfile({
    modelStep: params.modelStep,
    modelPreference: params.modelPreference,
    modelPolicy: params.modelPolicy,
    resolveProfile: resolveConfiguredProfile,
  });
  const selectedProfileId = selected?.profileId;
  const slotId = params.modelPolicy?.defaults?.steps?.[params.modelStep];
  const slotIsDirectSelection =
    !!slotId &&
    (!!params.modelPolicy?.invocationProfiles?.[slotId] ||
      !!params.modelPolicy?.profiles?.[slotId]);
  const calibration =
    selected && slotId && !slotIsDirectSelection
      ? selected.profile.calibration?.[slotId]
      : undefined;

  if (calibration?.timeoutMs !== undefined) {
    return {
      timeoutMs: calibration.timeoutMs,
      source: "model_calibration",
      selectedProfileId,
      calibrationSlotId: slotId,
    };
  }

  const writerId = calibration?.profileId?.trim();
  const writer = writerId ? params.modelPolicy?.profiles?.[writerId] : selected?.profile;
  const providerId = writer?.provider?.trim();
  const provider = providerId && params.modelPolicy?.providers?.[providerId]?.type;
  const timeoutMs = runnerTimeoutForProvider(params.fallbackTimeoutMs, params.providerTimeoutsMs, provider);
  const reasoningLimitMs = runnerTimeoutForProvider(timeoutMs, params.reasoningTimeoutsMs, provider);
  return {
    timeoutMs,
    ...(reasoningLimitMs > timeoutMs ? { reasoningLimitMs } : {}),
    source: "runner",
    ...(selectedProfileId ? { selectedProfileId } : {}),
  };
}
