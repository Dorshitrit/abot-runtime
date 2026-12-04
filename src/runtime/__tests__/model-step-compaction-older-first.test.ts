import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createModelStepCompactionController } from "../context/model-step-compaction.js";
import {
  createSemanticCompactionSha256Fingerprint as hash,
  type SemanticCompactionCheckpoint,
  type SemanticCompactionGenerationParams,
} from "../context/semantic-compaction/index.js";
import type { ContextCompactionProjectionRepair } from "../model/context-compaction-contracts.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createExecutionAgentCompactionController } from "../steps/execution-agent/compaction.js";
import { buildExecutionContinuationMessages } from "../steps/execution-agent/state-context.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation, readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const REPAIR: ContextCompactionProjectionRepair = Object.freeze({
  reason: "envelope_exceeds_available_input",
  originalInputTokens: 39_545, candidateInputTokens: 28_708, targetInputTokens: 26_704,
});

function toolBatch(callId: string, observation: string): ChatMessage[] {
  return [
    { role: "assistant", content: "", toolCalls: [{ callId, name: "runtime_capability", arguments: "{}" }] },
    { role: "tool", content: observation, toolCallId: callId, toolName: "runtime_capability" },
  ];
}

const PREVIOUS_DIGEST = "Digest kept from the earlier compaction";

/** An older batch the consumer has read, followed by a batch it has not read yet. */
function olderFirstFixture(options: { withOlderBatch?: boolean; withPreviousCheckpoint?: boolean } = {}) {
  const f = semanticContractFixture({ policy: "execution-agent-v1" });
  const earlier = toolBatch("earlier-1", "Observation covered by the earlier compaction");
  if (options.withPreviousCheckpoint) {
    const content = JSON.stringify(earlier[1]);
    const source = { sourceRef: "tool-result:earlier-1", content, sourceFingerprint: hash(content) };
    f.store.registerSources([source]);
    f.store.commit({
      ...f.params.binding, roleId: "supervisor", callId: "call-1",
      objectiveFingerprint: hash(f.params.request.prompt),
      kind: "runtime_semantic_compaction_checkpoint_v2", scopeId: "role:supervisor:call-1:continuation",
      sourceRevision: 1, continuation: compactContinuation(),
      sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: PREVIOUS_DIGEST }],
    });
  }
  const generate = vi.fn(async (params: SemanticCompactionGenerationParams) => {
    f.store.registerSources(params.sources);
    const checkpoint: SemanticCompactionCheckpoint = {
      ...params.binding, kind: "runtime_semantic_compaction_checkpoint_v2",
      scopeId: params.scopeId, sourceRevision: params.sourceRevision,
      sourceDigests: [
        ...(params.previous?.sourceDigests ?? []),
        ...params.sources.map(({ sourceRef, sourceFingerprint }) => ({
          sourceRef, sourceFingerprint, digest: "Digest of one read source",
        })),
      ],
      continuation: compactContinuation(),
    };
    return checkpoint;
  });
  const controller = createModelStepCompactionController(f.params.request, {
    call: { roleId: "supervisor", callId: "call-1", objective: f.params.request.prompt },
    sourceRevision: 2, allowedConsumers: f.params.binding.allowedConsumers,
    consumer: "execution.decision", supportsProjectionRepair: true,
    retainedToolCallIds: ["unread-1"],
  }, generate);
  const messages = controller.project([
    { role: "system", content: "Existing policy" },
    { role: "user", content: f.params.request.prompt },
    ...(options.withPreviousCheckpoint ? [earlier[1]!] : []),
    ...(options.withOlderBatch === false ? [] : toolBatch("older-1", "Observation the consumer already read")),
    ...toolBatch("unread-1", "Observation the consumer has not read"),
  ]);
  const stage = controller.getStages()[0]!;
  const compactedCallIds = () => generate.mock.calls.map(([params]) =>
    params.sources.filter(({ sourceRef }) => sourceRef.startsWith("tool-result:")).map(({ sourceRef }) => sourceRef),
  );
  return { stage, messages, generate, compactedCallIds };
}

function toolCallIds(messages: readonly ChatMessage[]): string[] {
  return messages.flatMap((message) => message.role === "tool" ? [message.toolCallId] : []);
}

test("older sources are compacted first and the unread batch stays raw when the boundary admits it", async () => {
  const f = olderFirstFixture();
  const canAdmitProjection = vi.fn(async () => true);
  const prepared = await f.stage.prepare(f.messages, { canAdmitProjection });
  if (prepared.kind !== "prepared") throw new Error("expected_preparation");
  expect(f.compactedCallIds()).toEqual([["tool-result:older-1"]]);
  expect(toolCallIds(prepared.preparation.messages)).toEqual(["unread-1"]);
  expect(prepared.preparation.messages.filter(({ role }) => role === "assistant")).toHaveLength(1);
  expect(prepared.preparation.hasExhaustedCompactionSources).toBe(false);
  // Confirmed once for an empty checkpoint, before any compactor call, and once for the real one.
  expect(canAdmitProjection).toHaveBeenCalledTimes(2);
});

test("the first confirmation carries the previous checkpoint at its real size", async () => {
  const f = olderFirstFixture({ withPreviousCheckpoint: true });
  const canAdmitProjection = vi.fn(async (_messages: readonly ChatMessage[]) => true);
  const prepared = await f.stage.prepare(f.messages, { canAdmitProjection });
  if (prepared.kind !== "prepared") throw new Error("expected_preparation");
  // The replacement cannot be smaller than what it already holds, so a doomed attempt is refused
  // before any compactor call instead of after one.
  expect(JSON.stringify(canAdmitProjection.mock.calls[0]![0])).toContain(PREVIOUS_DIGEST);
  expect(f.compactedCallIds()).toEqual([["tool-result:older-1"]]);
  expect(toolCallIds(prepared.preparation.messages)).toEqual(["unread-1"]);
});

test("an unread batch that cannot fit beside the smallest checkpoint costs no extra compactor call", async () => {
  const f = olderFirstFixture();
  const canAdmitProjection = vi.fn(async () => false);
  const prepared = await f.stage.prepare(f.messages, { canAdmitProjection });
  if (prepared.kind !== "prepared") throw new Error("expected_preparation");
  expect(f.compactedCallIds()).toEqual([["tool-result:older-1", "tool-result:unread-1"]]);
  expect(toolCallIds(prepared.preparation.messages)).toEqual([]);
  expect(prepared.preparation.hasExhaustedCompactionSources).toBe(true);
  expect(canAdmitProjection).toHaveBeenCalledTimes(1);
});

test("a real checkpoint the boundary rejects falls back to compacting every source", async () => {
  const f = olderFirstFixture();
  const canAdmitProjection = vi.fn<(messages: readonly ChatMessage[]) => Promise<boolean>>()
    .mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const prepared = await f.stage.prepare(f.messages, { canAdmitProjection });
  if (prepared.kind !== "prepared") throw new Error("expected_preparation");
  expect(f.compactedCallIds()).toEqual([
    ["tool-result:older-1"], ["tool-result:older-1", "tool-result:unread-1"],
  ]);
  expect(toolCallIds(prepared.preparation.messages)).toEqual([]);
});

test.each([
  { name: "the boundary offers no admission check", context: undefined },
  { name: "a repair cycle follows a rejected projection", context: { canAdmitProjection: async () => true, projectionRepair: REPAIR } },
])("every source is compacted when $name", async ({ context }) => {
  const f = olderFirstFixture();
  const prepared = await f.stage.prepare(f.messages, context);
  if (prepared.kind !== "prepared") throw new Error("expected_preparation");
  expect(f.compactedCallIds()).toEqual([["tool-result:older-1", "tool-result:unread-1"]]);
});

test("the unread batch is compacted when no older source remains", async () => {
  const f = olderFirstFixture({ withOlderBatch: false });
  const canAdmitProjection = vi.fn(async () => true);
  const prepared = await f.stage.prepare(f.messages, { canAdmitProjection });
  if (prepared.kind !== "prepared") throw new Error("expected_preparation");
  expect(f.compactedCallIds()).toEqual([["tool-result:unread-1"]]);
  expect(canAdmitProjection).not.toHaveBeenCalled();
});

test("the Execution Agent decision keeps the results of the previous activation raw", async () => {
  const compact = semanticContractFixture({ policy: "execution-agent-v1" });
  const f = await createControlsEvidenceFixture({
    contextCompactionStore: compact.store,
    modelGatewayClient: compact.params.request.modelGatewayClient,
    runnerConfig: compact.params.request.runnerConfig,
    modelPolicy: compact.params.request.modelPolicy,
  });
  const readEarlier = await f.addResult("Body the agent already read");
  const unread = await f.addResult("Body the agent has not read");
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const prepareFor = async (consumer: "execution.decision" | "execution.response") => {
    compact.captured.length = 0;
    const stage = createExecutionAgentCompactionController(f.request, {
      head, call, steeringSnapshot: f.steering.snapshot(), consumer,
      allowedConsumers: ["execution.decision", "execution.response"],
    }).getStages()[0]!;
    const prepared = await stage.prepare(buildExecutionContinuationMessages(head, call), {
      canAdmitProjection: async () => true,
    });
    if (prepared.kind !== "prepared") throw new Error("expected_preparation");
    const compacted = compact.captured.flatMap((input) => readCompactionEnvelope(input).newSources ?? [])
      .map(({ sourceRef }) => sourceRef).filter((sourceRef) => sourceRef.startsWith("tool-result:"));
    return { compacted, raw: toolCallIds(prepared.preparation.messages) };
  };
  expect(await prepareFor("execution.decision")).toEqual({
    compacted: [`tool-result:${readEarlier}`], raw: [unread],
  });
  expect(await prepareFor("execution.response")).toEqual({
    compacted: [`tool-result:${readEarlier}`, `tool-result:${unread}`], raw: [],
  });
});
