import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createModelStepCompactionController } from "../context/model-step-compaction.js";
import { scanCompactionSources } from "../context/model-step-compaction-projection.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { estimateMessagesTokens } from "../context/token-estimator.js";
import { resolveModelContextAdmission } from "../model/model-context-budget.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { RequestExecutionScope } from "../request/execution-scope.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { compactContinuation, readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const step = "execution.decision";
const fact = "final-status=disputed-5817";
const continuation = compactContinuation({ currentState: "Observation recorded." });
const format = {
  type: "json_schema", name: "observation", strict: true,
  schema: { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: false },
} as const;

// The compactor extracts the observation from its input. If asked to shorten it,
// it returns the same account, so only the runtime can remove the last fact.
function summarize(messages: readonly ChatMessage[]) {
  const input = readCompactionEnvelope(messages);
  const sourceDigests = Object.fromEntries(input.newSources!.map(source => {
    const message = JSON.parse(source.content) as ChatMessage;
    const digest = message.role === "tool" ? message.content.split("Observation: ")[1] : "Requested the observation.";
    return [source.sourceKey, digest];
  }));
  return JSON.stringify(input.kind === "runtime_semantic_compaction_digest_repair_v1"
    ? sourceDigests : { continuation, sourceDigests });
}

async function decision(checkpointTokens: number, fixedTokens: number, contextWindowTokens = 32_000) {
  const f = semanticContractFixture({
    policy: "execution-agent-v1", contextWindowTokens, output: (_, messages) => summarize(messages),
  });
  const { binding, scopeId, sourceRevision } = f.params;
  const { runnerConfig } = f.params.request;
  const request = deriveTestRequestExecutionScope(f.params.request as RequestExecutionScope, {
    runnerConfig: {
      ...runnerConfig,
      context: { ...runnerConfig.context, outputReserveTokens: 4_096, safetyReserveTokens: 1_200 },
      steps: { ...runnerConfig.steps, [step]: { timeoutMs: 5_000 } },
    },
  });
  const { budget } = resolveModelContextAdmission({ ...request, modelStep: step, requestFormat: format });
  const assess = (messages: readonly ChatMessage[]) => assessRequestMessagesBudget({ messages, budget, format });
  const fixed: ChatMessage[] = [
    { role: "system", content: "" }, { role: "user", content: request.prompt },
  ];
  // Calibrate with the runtime's estimator, including message overhead and schema.
  fixed[0] = { role: "system", content: "ab".repeat(fixedTokens - assess(fixed).budget.estimatedInputTokens) };
  const evidence = (digest: string): ChatMessage[] => [
    { role: "assistant", content: "", toolCalls: [{ callId: "sample", name: "inspect", arguments: "{}" }] },
    { role: "tool", toolName: "inspect", toolCallId: "sample", content: "background ".repeat(1_200) + "Observation: " + digest },
  ];
  const checkpoint = (digest: string) => buildCheckpointMessage({
    ...binding, scopeId, sourceRevision, continuation, kind: "runtime_semantic_compaction_checkpoint_v2",
    sourceDigests: scanCompactionSources(evidence(digest), scopeId, new Map()).map(({ source }, index) => ({
      sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint,
      digest: index === 0 ? "Requested the observation." : digest,
    })),
  });
  const remaining = checkpointTokens - estimateMessagesTokens([checkpoint(fact)]);
  const digest = "reading ".repeat(Math.floor(remaining / 4)) + "x ".repeat(remaining % 4) + fact;
  const original = [...fixed, ...evidence(digest)];
  const proposed = [...fixed, checkpoint(digest)];
  const first = assess(proposed);
  expect(assess(original).fits).toBe(false);
  expect(first.budget.estimatedInputTokens).toBe(fixedTokens + checkpointTokens);
  expect(first.budget.availableInputTokens).toBe(contextWindowTokens - 4_096 - 1_200);

  const controller = createModelStepCompactionController(request, {
    call: { roleId: binding.roleId, callId: binding.callId, objective: request.prompt },
    scopeId, sourceRevision, consumer: step, allowedConsumers: binding.allowedConsumers,
    nextStepReserveTokens: 2_048, supportsProjectionRepair: true,
  });
  f.countInputTokens.mockResolvedValue(undefined);
  const compact = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async input => {
    if (input.modelStep !== step) return compact(input);
    const visible = JSON.stringify(input.messages);
    const status = visible.match(/final-status=([\w-]+)/)?.[1] ?? "unknown";
    return { text: JSON.stringify({ status }), meta: {} };
  });
  const result = await request.modelSteps.invoke({
    modelStep: step, format, messages: original, contextCompaction: controller,
    timeoutReason: "decision_timeout", accept: text => JSON.parse(text),
  });
  const delivered = f.invoke.mock.calls.filter(([input]) => input.modelStep === step);
  expect(delivered).toHaveLength(1);
  const sent = delivered[0]![0].messages as readonly ChatMessage[];
  const final = assess(sent);
  expect(final.fits).toBe(true);
  expect(f.countInputTokens.mock.calls.some(([input]) =>
    input.modelStep === step && JSON.stringify(input.messages) === JSON.stringify(proposed))).toBe(true);
  const saved = f.store.get(scopeId)!;
  const ref = saved.sourceDigests.at(-1)!;
  expect(f.store.materializeSource(ref.sourceRef, ref.sourceFingerprint)?.content.includes(fact)).toBe(true);
  return {
    firstFits: first.fits, sentTokens: final.budget.estimatedInputTokens,
    status: result.status, compactorCalls: f.captured.length,
  };
}

test.each([
  { size: 9_600, window: 32_000 },
  { size: 9_601, window: 32_000 },
  // The same source, digest, schema and reserves, with four more tokens of context.
  { size: 9_601, window: 32_004 },
])("EA keeps the last fact without another model call for a fitting $size-token checkpoint in $window",
  async ({ size, window }) => {
    const result = await decision(size, 12_800, window);
    expect(result.firstFits).toBe(true);
    expect(result, `Proposed ${12_800 + size}, delivered ${result.sentTokens}`)
      .toMatchObject({ status: "disputed-5817", compactorCalls: 1 });
  });

test("EA reduces an actually oversized envelope even when the checkpoint alone is small enough", async () => {
  const result = await decision(9_600, 17_105);
  expect(result.firstFits).toBe(false);
  expect(result.sentTokens).toBeLessThanOrEqual(26_704);
});
