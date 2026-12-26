import type { ModelStep } from "../../../shared/model-steps.js";
import { resolveModelContextAdmission } from "../../model/model-context-budget.js";
import { resolveAvailableInputTokens } from "../request-context-budget.js";
import type { SemanticCompactionSourceIdentity } from "./contracts.js";
import type { SemanticCompactionGenerationParams } from "./generation-contracts.js";

import {
  assertInheritedCompactionSourceDigests,
  resolvePriorCompactionSourceDigests,
  retainedCompactionDigests,
} from "./inherited-source-digests.js";

/** A shared checkpoint must fit every declared consumer, starting with its caller. */
export function prepareReplacementCompactionBudget(
  params: SemanticCompactionGenerationParams,
  sources: readonly SemanticCompactionSourceIdentity[] = params.sources,
  completeSource = true,
) {
  assertInheritedCompactionSourceDigests(params);
  const prior = resolvePriorCompactionSourceDigests(params);
  const retained = retainedCompactionDigests(params);
  if (params.previous && retained.some(({ sourceRef, sourceFingerprint }) =>
    !params.request.contextCompactionStore?.materializeSource(sourceRef, sourceFingerprint))) {
    throw new Error("context_compaction_source_binding_required");
  }
  const outputSources = Object.freeze(
    (retained.length ? sources : [...prior, ...sources]).map(
      ({ sourceRef, sourceFingerprint }) =>
        Object.freeze({ sourceRef, sourceFingerprint }),
    ),
  );
  const allowedConsumers = [...new Set(params.binding.allowedConsumers)];
  const consumer =
    params.consumer ??
    (allowedConsumers.length === 1 ? allowedConsumers[0] : undefined);
  if (consumer === undefined || !allowedConsumers.includes(consumer))
    throw new Error("context_compaction_budget_consumer_invalid");
  const admissions = [
    consumer,
    ...allowedConsumers.filter((step) => step !== consumer),
  ].map((step) => resolveConsumerBudget(params, step));
  const distinctAdmissions = new Map<string, (typeof admissions)[number]>();
  for (const entry of admissions) {
    const { invocation, budget } = entry.admission;
    // Local thinking can change transport instructions even when two steps share a profile.
    const localReasoning = invocation.profile.provider === "ollama" || invocation.profile.provider === "llamacpp"
      ? {
          think: invocation.think, budget: invocation.reasoningBudget, source: invocation.reasoningControlSource,
          parameters: invocation.parameters, generation: invocation.profile.generation, options: invocation.profile.options,
        }
      : undefined;
    const measurementIdentity = JSON.stringify({
      profileId: invocation.profile.id,
      provider: invocation.profile.provider,
      model: invocation.model,
      contextWindowTokens: budget.contextWindowTokens,
      tokenEstimation: budget.tokenEstimation,
      instructions: invocation.instructions ?? [],
      localReasoning,
    });
    if (!distinctAdmissions.has(measurementIdentity))
      distinctAdmissions.set(measurementIdentity, entry);
  }
  const consumers = Object.freeze([...distinctAdmissions.values()]);
  const generationTarget = params.checkpointTarget?.sourceCount === prior.length + sources.length
    ? params.checkpointTarget.tokens
    : Infinity;
  return Object.freeze({
    // EA writes only new keys. Admission still measures the assembled checkpoint.
    retained,
    outputSources,
    checkConsumerCapacity: completeSource ? params.checkCheckpointCapacity : undefined,
    checkpointTokenAllowance: Math.min(
      generationTarget,
      ...consumers.map((entry) => entry.checkpointTokenAllowance),
    ),
    consumer,
    admission: admissions[0]!.admission,
    consumers,
  });
}

function resolveConsumerBudget(
  params: SemanticCompactionGenerationParams,
  consumer: ModelStep,
) {
  const admission = resolveModelContextAdmission({
    runnerConfig: params.request.runnerConfig,
    agentMode: params.request.agentMode,
    modelStep: consumer,
    requestFormat: { type: "text" },
    reasoningPreference: params.request.reasoningPreference,
    ...(params.request.modelPreference
      ? { modelPreference: params.request.modelPreference }
      : {}),
    ...(params.request.modelPolicy
      ? { modelPolicy: params.request.modelPolicy }
      : {}),
  });
  // A future consumer's full input is only known when it is assembled.
  const checkpointTokenAllowance = resolveAvailableInputTokens(admission.budget);
  if (checkpointTokenAllowance < 1)
    throw new Error("context_compaction_token_allowance_invalid");
  return Object.freeze({ consumer, admission, checkpointTokenAllowance });
}
