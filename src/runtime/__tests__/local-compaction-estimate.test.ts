import { expect, test } from "vitest";
import type { ChatMessage, ModelGatewayPolicyConfig } from "../../model-gateway/types.js";
import { assessSemanticCompactionMessagesForAdmission } from "../context/semantic-compaction/generation-admission.js";
import { createSemanticCompactionFormat } from "../context/semantic-compaction/format.js";
import { measureSemanticCheckpoint } from "../context/semantic-compaction/output-validation.js";
import { prepareReplacementCompactionBudget } from "../context/semantic-compaction/replacement-budget.js";
import { doesSuperCompactionStageFit } from "../context/super-compaction/model-call.js";
import { compactContinuation, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";

const messages: ChatMessage[] = [{ role: "user", content: '{"observation":"source"}' }];

test.each(["llamacpp", "ollama"] as const)("%s includes active reasoning guidance in compactor and checkpoint fallback estimates", async provider => {
  const f = semanticContractFixture();
  const profile = { provider: "local", model: "custom-local-model", contextWindowTokens: 16_384, supportsThinking: true,
    calibration: { disabled: { generation: { reasoningEffort: "none" as const } } } };
  const policy: ModelGatewayPolicyConfig = { providers: { local: { type: provider } }, profiles: { chosen: profile },
    defaults: { profileId: "chosen", steps: { "worker.result": "disabled" } } };
  const request = { ...f.params.request, agentMode: "deep" as const, modelPolicy: policy,
    modelGatewayClient: { ...f.params.request.modelGatewayClient, countInputTokens: undefined } };
  const disabled = { ...request, modelPolicy: { ...policy, defaults: { ...policy.defaults, steps: {
    "context.compact": "disabled", "super.compact.coverage": "disabled",
  } } } };
  const format = createSemanticCompactionFormat(f.params.sources, 4_000);
  const generationMessages: ChatMessage[] = [{ role: "system", content: "Summarize the supplied evidence." }, ...messages];
  const generatorInput = await assessSemanticCompactionMessagesForAdmission(request, generationMessages, format, undefined);
  const disabledInput = await assessSemanticCompactionMessagesForAdmission(disabled, generationMessages, format, undefined);
  expect(generatorInput.assessment.budget.measuredInputTokens).toBeUndefined();
  expect(generatorInput.assessment.budget.estimatedInputTokens).toBeGreaterThan(disabledInput.assessment.budget.estimatedInputTokens);

  const binding = { ...f.params.binding, allowedConsumers: ["worker.decision", "worker.result"] as const };
  const params = { ...f.params, request, binding, consumer: "worker.decision" as const };
  const budget = prepareReplacementCompactionBudget(params);
  expect(budget.consumers.map(row => row.consumer)).toEqual(["worker.decision", "worker.result"]);
  const checkpoint = { ...binding, kind: "runtime_semantic_compaction_checkpoint_v2" as const,
    scopeId: params.scopeId, sourceRevision: params.sourceRevision, continuation: compactContinuation(),
    sourceDigests: [{ sourceRef: f.source.sourceRef, sourceFingerprint: f.source.sourceFingerprint, digest: "Observed the source." }] };
  const [thinking, plain] = await Promise.all(budget.consumers.map(consumer =>
    measureSemanticCheckpoint(params, checkpoint, consumer, request.abortSignal)));
  expect(thinking!.estimated && plain!.estimated).toBe(true);
  expect(thinking!.inputTokens).toBeGreaterThan(plain!.inputTokens);

  const stage = { stage: "coverage" as const, baseMessages: messages, maxCharacters: 300 };
  // Locate the exact none-mode window boundary. The same pending output no longer fits with reasoning enabled.
  let minimum = 0, maximum = profile.contextWindowTokens;
  while (minimum + 1 < maximum) {
    const reserve = Math.floor((minimum + maximum) / 2);
    if (await doesSuperCompactionStageFit({ ...stage, request: disabled }, reserve)) minimum = reserve;
    else maximum = reserve;
  }
  expect(await doesSuperCompactionStageFit({ ...stage, request: disabled }, minimum)).toBe(true);
  expect(await doesSuperCompactionStageFit({ ...stage, request }, minimum)).toBe(false);
});
