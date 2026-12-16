import { expect, test } from "vitest";
import { buildOpenAIInputTokenCountPayload } from "../../model-gateway/providers/openai/payload.js";
import { generateSemanticCompactionCandidateBatched } from "../context/semantic-compaction/index.js";
import { buildSemanticCompactionMessages } from "../context/semantic-compaction/generation-input.js";
import { projectExecutionCompactionObjective } from "../context/execution-compaction-objective.js";
import { buildMinimalSemanticCompactionInstructions } from "../context/semantic-compaction/minimal-instructions.js";
import { executionObservationCoverageInstructions, resolveSemanticCompactionInstructions } from "../context/semantic-compaction/execution-evidence-instructions.js";
import { SEMANTIC_COMPACTION_INSTRUCTIONS } from "../context/semantic-compaction/prompt.js";
import {
  semanticContractFixture,
  readCompactionEnvelope,
  COMPACTION_FACT,
  CONFIGURED_COMPACTION_GUIDANCE,
  CALIBRATED_COMPACTION_GUIDANCE,
} from "./support/semantic-compaction-contract-fixture.js";

const projectionRepairs = [{
  reason: "projection_not_reduced" as const,
  originalInputTokens: 12000,
  candidateInputTokens: 12300,
  targetInputTokens: 11000,
}, {
  reason: "envelope_exceeds_available_input" as const,
  originalInputTokens: 39_545,
  candidateInputTokens: 28_708,
  targetInputTokens: 26_704,
}];

test.each(projectionRepairs.flatMap((projectionRepair) =>
  [false, true].map((sliced) => ({ projectionRepair, sliced })),
))("EA $projectionRepair.reason repair preserves batch/slice context and bindings (sliced=$sliced)", async ({ projectionRepair, sliced }) => {
  const fixture = semanticContractFixture({ policy: "execution-agent-v1", sliced });
  const originalPolicy = structuredClone(fixture.params.request.modelPolicy);
  const candidate = await generateSemanticCompactionCandidateBatched({
    ...fixture.params,
    projectionRepair,
  });
  expect(candidate.continuation.currentState).toBe(COMPACTION_FACT);
  expect(candidate.sourceDigests).toEqual([expect.objectContaining({
    sourceRef: fixture.source.sourceRef,
    sourceFingerprint: fixture.source.sourceFingerprint,
  })]);
  expect(fixture.store.get(fixture.params.scopeId)).toBeUndefined();
  expect(fixture.params.request.modelPolicy).toEqual(originalPolicy);
  const envelopes = fixture.captured.map(readCompactionEnvelope);
  for (const messages of fixture.captured) {
    // Verify instruction-owner selection and exact authority data, not prompt wording.
    expect(messages[0]?.content).toContain(buildMinimalSemanticCompactionInstructions(projectionRepair));
    for (const rule of executionObservationCoverageInstructions(fixture.params.binding.allowedConsumers))
      expect(messages[0]?.content).toContain(rule);
    expect(messages[0]?.content).not.toContain(resolveSemanticCompactionInstructions(["execution.decision"]));
    const envelope = JSON.parse(messages[1]!.content) as Record<string, unknown>;
    expect(envelope.currentRequest).toBe(fixture.params.request.prompt);
    expect(envelope.active).toEqual({
      roleId: fixture.params.binding.roleId,
      callId: fixture.params.binding.callId,
      preservationObjectiveRef: "currentRequest",
      allowedConsumers: fixture.params.binding.allowedConsumers,
    });
    expect(fixture.params.preservationObjective).toBe(envelope.currentRequest);
  }
  for (const [input] of fixture.invoke.mock.calls) {
    expect(input.format).toMatchObject({ type: "json_schema", calibrationInstructions: "omit" });
  }
  const countPayloads = fixture.countInputTokens.mock.calls
    .map(([input]) => input)
    .filter(({ modelStep }) => modelStep === "context.compact")
    .map(buildOpenAIInputTokenCountPayload);
  expect(countPayloads.length).toBeGreaterThan(0);
  for (const payload of [...countPayloads, ...fixture.providerPayloads]) {
    expect(JSON.stringify(payload)).not.toContain(CONFIGURED_COMPACTION_GUIDANCE);
    expect(JSON.stringify(payload)).not.toContain(CALIBRATED_COMPACTION_GUIDANCE);
    expect(JSON.stringify(payload)).not.toContain("calibrationInstructions");
    expect(payload).not.toHaveProperty("text");
    expect(payload.tools).toEqual([expect.objectContaining({
      type: "function", name: "context_compaction", strict: true,
      parameters: expect.objectContaining({ type: "object" }),
    })]);
    expect(payload.tool_choice).toEqual({ type: "function", name: "context_compaction" });
  }
  if (!sliced) {
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.newSources).toEqual([expect.objectContaining({
      sourceKey: "source_0",
      sourceRef: fixture.source.sourceRef,
      content: fixture.source.content,
    })]);
    return;
  }
  expect(envelopes.length).toBeGreaterThan(1);
  expect(envelopes.map(({ sourceSlice }) => sourceSlice!.content).join("")).toBe(fixture.source.content);
  expect(envelopes.slice(1).every(({ partialSourceFold }) => partialSourceFold !== undefined)).toBe(true);
});

test("only identical objectives that save space can refer to the current request", () => {
  const { params } = semanticContractFixture({ policy: "execution-agent-v1" });
  const prompt = params.request.prompt;
  const input = (text: string, objective: string) => readCompactionEnvelope(
    buildSemanticCompactionMessages({ ...params, request: { ...params.request, prompt: text },
      preservationObjective: objective }),
  );
  const linked = input(prompt, prompt);
  expect(linked).toMatchObject({ currentRequest: prompt, active: { preservationObjectiveRef: "currentRequest" } });
  expect(linked).not.toHaveProperty("active.preservationObjective");
  const steered = projectExecutionCompactionObjective(prompt, [{ text: "Compare only the first two sources." }]);
  for (const [text, objective] of [[prompt, steered], [prompt, prompt + " "], ["Hi", "Hi"]] as const) {
    const separate = input(text, objective);
    expect(separate).toMatchObject({ currentRequest: text, active: { preservationObjective: objective } });
    expect(separate).not.toHaveProperty("active.preservationObjectiveRef");
  }
});

test("ordinary non-EA semantic instruction owner is unchanged", () => {
  expect(resolveSemanticCompactionInstructions(["worker.decision"])).toBe(SEMANTIC_COMPACTION_INSTRUCTIONS);
  expect(resolveSemanticCompactionInstructions(["execution.decision", "worker.decision"])).toBe(SEMANTIC_COMPACTION_INSTRUCTIONS);
});
