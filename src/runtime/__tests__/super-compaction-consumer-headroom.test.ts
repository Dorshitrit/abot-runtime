import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createModelStepCompactionController } from "../context/model-step-compaction.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { projectSuperContinuation } from "../context/super-compaction/continuation-projection.js";
import { generateSuperCompactionCandidate } from "../context/super-compaction/run.js";
import { admitCompactedContext } from "../model/context-compaction-admission.js";
import { createModelContextAssessment } from "../model/model-context-assessment.js";
import { resolveModelContextAdmission } from "../model/model-context-budget.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS as consumers } from "../orchestration/worker-capabilities/payload-contracts.js";
import type { ModelGatewayClient } from "../ports.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const fact = "Receipt confirmation ZX-81953";
const scopeId = "role:worker:consumer-headroom";
const baseWindow = 32_000;
const outputReserveTokens = 6_000;
const safetyReserveTokens = 500;
const baseDigestBytes = 6_000;

// Deterministic byte tokenizer. Size follows the entire serialized message array,
// including framing and escaping, regardless of the source or compaction stage.
function tokens(messages: readonly ChatMessage[]) {
  return Buffer.byteLength(JSON.stringify(messages), "utf8");
}

function receiptDigest(bytes: number, suffix: string) {
  const unit = "审计记录 ";
  const room = bytes - Buffer.byteLength(suffix);
  const text = unit.repeat(Math.floor(room / Buffer.byteLength(unit)));
  return text + "x".repeat(room - Buffer.byteLength(text)) + suffix;
}

function receipt(id: string, suffix: string): ChatMessage[] {
  return [
    { role: "assistant", content: "", toolCalls: [{ callId: id, name: "read", arguments: "{}" }] },
    { role: "tool", toolCallId: id, toolName: "read", content: "审计记录 ".repeat(1_100) + suffix },
  ];
}

const countInputTokens: NonNullable<ModelGatewayClient["countInputTokens"]> = async input => {
  const invocation = resolveModelInvocation(input);
  const schemaBytes = typeof input.format === "object" && input.format.type === "json_schema"
    ? Buffer.byteLength(JSON.stringify(input.format)) : 0;
  return {
    inputTokens: tokens(input.messages as readonly ChatMessage[]) + schemaBytes,
    profileId: invocation.profile.id, provider: invocation.profile.provider,
    model: invocation.model, contextWindowTokens: invocation.profile.contextWindowTokens,
    source: "provider_input_token_count",
  };
};

function receiptWriter(digestBytes: number) {
  const continuation = "Receipts read. The confirmation is in the evidence.";
  const firstBytes = Math.floor(digestBytes / 2) - 100;
  return vi.fn<ModelGatewayClient["invoke"]>(async input => {
    if (input.modelStep === "super.compact.continuation") return { text: continuation, meta: {} };
    // A tighter full envelope may ask for a fresh, smaller account of a source.
    if (input.modelStep === "super.compact.coverage") return { text: "Full receipt.", meta: {} };
    if (input.modelStep === "super.compact.content") {
      return { text: JSON.stringify(input.messages).includes(fact) ? fact : "Receipt recorded", meta: {} };
    }
    expect(input.modelStep).toBe("super.compact.whole_source");
    const digest = JSON.stringify(input.messages).includes(fact)
      ? receiptDigest(digestBytes - firstBytes, fact)
      : receiptDigest(firstBytes, "Receipt recorded");
    const text = JSON.stringify({ digest, continuation });
    expect(Buffer.byteLength(text)).toBeLessThan(outputReserveTokens);
    return { text, meta: {} };
  });
}

async function compact(digestBytes: number, fixedBytes: number, contextWindowTokens = baseWindow) {
  const original = createCompactionRequest({
    requestId: "super-consumer-headroom", prompt: "Report the receipt confirmation.", invoke: receiptWriter(digestBytes),
  });
  const config = projectSuperCompactionConfiguration(original, original.executionPolicy.authority);
  const profileId = "compact-test-profile";
  const request = deriveTestRequestExecutionScope(original, {
    runnerConfig: {
      ...config.runnerConfig,
      context: { ...config.runnerConfig.context, outputReserveTokens, safetyReserveTokens },
    },
    modelPolicy: {
      ...config.modelPolicy,
      profiles: { [profileId]: { ...config.modelPolicy!.profiles![profileId]!, contextWindowTokens } },
    },
    modelGatewayClient: { ...original.modelGatewayClient, countInputTokens },
  });
  const controller = createModelStepCompactionController(request, {
    call: { roleId: "worker", callId: "worker-1", objective: request.prompt },
    scopeId, sourceRevision: 1, consumer: "worker.result", allowedConsumers: consumers,
    projectContinuation: projectSuperContinuation,
  }, generateSuperCompactionCandidate);
  const messages = controller.project([
    { role: "system", content: "p".repeat(fixedBytes) },
    { role: "user", content: request.prompt },
    ...receipt("first", "Receipt recorded"),
    ...receipt("last", fact),
  ]);
  // Use the same complete text envelope under every declared consumer's profile.
  function assessmentFor(modelStep: (typeof consumers)[number]) {
    const admission = resolveModelContextAdmission({
      runnerConfig: request.runnerConfig, agentMode: request.agentMode,
      modelStep, modelPolicy: request.modelPolicy, requestFormat: { type: "text" },
    });
    return createModelContextAssessment({
      request, params: { modelStep, format: { type: "text" } }, admission, assertCurrent() {},
    });
  }
  const { assess } = assessmentFor("worker.result");
  const assessment = await assess(messages);
  expect(assessment.fits).toBe(false);
  let uncut: readonly ChatMessage[] | undefined;
  const admitted = await admitCompactedContext({
    messages, assessment, controller,
    async assess(projected, signal) {
      const measured = await assess(projected, signal);
      if (projected.some(message => message.content.includes("runtime_semantic_compaction_checkpoint_v2")
        && message.content.includes(fact))) {
        expect(measured.budget.measuredInputTokens).toBe(tokens(projected));
        expect(measured.fits).toBe(tokens(projected) <= contextWindowTokens - outputReserveTokens - safetyReserveTokens);
        uncut ??= projected;
      }
      return measured;
    },
    assertCurrent() {}, assertNotAborted() {}, abortSignal: request.abortSignal,
    identity: { requestId: request.requestId, invocationId: "consumer-headroom", modelStep: "worker.result",
      profileId, provider: "test", model: "compact-test-model" },
  });
  expect(uncut).toBeDefined();
  const standalone = uncut!.find(message => message.content.includes(fact))!;
  const budgets = await Promise.all(consumers.map(step => assessmentFor(step).assess(uncut!)));
  for (const { budget } of budgets) {
    expect(budget.measuredInputTokens).toBe(tokens(uncut!));
    expect(budget.availableInputTokens).toBe(contextWindowTokens - outputReserveTokens - safetyReserveTokens);
  }
  const store = request.contextCompactionStore!;
  const stored = store.get(scopeId)!;
  const originals = stored.sourceDigests.map(({ sourceRef, sourceFingerprint }) =>
    store.materializeSource(sourceRef, sourceFingerprint));
  expect(originals.filter(source => source?.content.includes(fact))).toHaveLength(1);
  expect(standalone.content.split(fact)).toHaveLength(2);
  const committed = buildCheckpointMessage(stored, { projectContinuation: projectSuperContinuation });
  expect(admitted.assessment.fits).toBe(true);
  expect(admitted.messages).toContainEqual(committed);
  expect(admitted.assessment.budget.measuredInputTokens).toBe(tokens(admitted.messages));
  return {
    standaloneTokens: tokens([standalone]), uncutTokens: tokens(uncut!), budgets,
    admittedTokens: tokens(admitted.messages),
    confirmationVisible: admitted.messages.some(message => message.content.includes(fact)),
  };
}

async function digestSizeFor(target: number) {
  // Calibrate with the real controller so changes to labels, hashes or metadata
  // cannot move the boundary by accident. Vary only the two digest bodies.
  const baseline = await compact(baseDigestBytes, 1_000);
  return baseDigestBytes + target - baseline.standaloneTokens;
}

test.each([
  { target: 9_600, window: baseWindow },
  { target: 9_601, window: baseWindow },
  { target: 9_601, window: baseWindow + 4 },
])(
  "SUPER keeps the only confirmation in a $target-token checkpoint when all inputs fit in $window",
  async ({ target, window }) => {
    const result = await compact(await digestSizeFor(target), 1_000, window);
    expect(result.standaloneTokens).toBe(target);
    expect(result.budgets.every(({ fits }) => fits)).toBe(true);
    expect(result.confirmationVisible,
      `Checkpoint ${result.standaloneTokens}, complete input ${result.uncutTokens}, admitted ${result.admittedTokens}`,
    ).toBe(true);
  },
);

test("SUPER respects the consumer's output and safety reserves when fixed input leaves too little room", async () => {
  const result = await compact(await digestSizeFor(9_600), 17_000);
  expect(result.standaloneTokens).toBe(9_600);
  expect(result.uncutTokens).toBeGreaterThan(baseWindow - outputReserveTokens - safetyReserveTokens);
  expect(result.budgets.every(({ fits }) => !fits)).toBe(true);
  expect(result.admittedTokens).toBeLessThanOrEqual(baseWindow - outputReserveTokens - safetyReserveTokens);
  expect(result.admittedTokens).toBeLessThan(result.uncutTokens);
});
