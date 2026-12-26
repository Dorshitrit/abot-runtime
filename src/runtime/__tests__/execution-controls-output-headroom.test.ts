import { expect, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { applyAnthropicComputedOutputBudget } from "../../model-gateway/providers/anthropic/output-budget.js";
import { buildAnthropicMessagesPayload } from "../../model-gateway/providers/anthropic/payload.js";
import { createProviderEnvelopeFingerprint } from "../../model-gateway/providers/envelope-budget.js";
import type { ChatMessage, ModelGatewayPolicyConfig } from "../../model-gateway/types.js";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import type { ModelGatewayInvokeParams } from "../ports.js";
import { refineExecutionCapabilityInvocations } from "../steps/execution-agent/refinement.js";
import {
  activeEvidenceCall, controlsReply, createControlsEvidenceFixture, evidenceDescriptor, runtimeCapsule,
} from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation, readCompactionEnvelope } from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

const model = "claude-haiku-5-5";
const policy: ModelGatewayPolicyConfig = {
  outputSafetyReserveTokens: 1_200,
  providers: { cloud: { type: "anthropic" } },
  profiles: { test: { provider: "cloud", model, contextWindowTokens: 32_000 } },
  defaults: { profileId: "test", steps: {
    "execution.decision": "execution.decision", "execution.response": "execution.response",
    "capability.controls": "capability.controls", "context.compact": "context.compact",
  } },
};
const descriptor: CapabilityDescriptor = {
  ...evidenceDescriptor, selectionControlIds: ["cwd"],
  controls: {
    type: "object", additionalProperties: false, required: ["cwd", "command"],
    properties: {
      cwd: { type: "string", minLength: 1, maxLength: 4096 },
      command: { type: "string", minLength: 1, maxLength: 24_576 },
    },
  },
};
const fact = "output_name=verified.txt";
const raw = "ORIGINAL_RECORD\n".repeat(900) + fact;

function allowance(input: ModelGatewayInvokeParams, inputTokens: number) {
  const invocation = resolveModelInvocation(input);
  const payload = buildAnthropicMessagesPayload({ requestBody: input, invocation });
  applyAnthropicComputedOutputBudget({
    requestBody: input, invocation, endpoint: "chat", fetchImpl: fetch, abortSignal: input.abortSignal,
    inputTokenMeasurement: { source: "provider_input_token_count", inputTokens,
      providerEnvelopeFingerprint: createProviderEnvelopeFingerprint(payload) },
  }, payload);
  return payload.max_tokens;
}

test.each([
  { outcome: "execute", initialInput: 16_234, compacted: 8_000 },
  { outcome: "cutoff", initialInput: 16_234, compacted: 8_000 },
  { outcome: "execute", initialInput: 14_938, compacted: 13_938 },
])("32K Controls recover and look up a receipt with $initialInput input tokens ($outcome)", async ({ outcome, initialInput, compacted }) => {
  const exhausted = 30_800 - initialInput;
  const cutoff = (text: string) => ({ text, meta: { providerCompletionReason: "max_tokens",
    usage: { inputTokens: initialInput, outputTokens: exhausted } } });
  const secondCut = outcome === "cutoff";
  const f = await createControlsEvidenceFixture({ modelPolicy: policy });
  const root = activeEvidenceCall(f.ledger.current());
  const started = await f.commit({
    authority: "active_role", type: "begin_capability_execution", callId: root.callId,
    invocationAttempt: root.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
    intent: "Inspect the records.", controlsJson: JSON.stringify({ path: "records" }),
  });
  const executionId = started.state.capabilityExecutions[0]!.executionId;
  const head = await f.commit({
    authority: "runtime", type: "settle_capability_execution", callId: root.callId, executionId,
    outcome: "succeeded", summary: "Read records.",
    exactResult: { kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
      result: { tool: "example", ok: true, producedNewInformation: true, content: "Collected.", stdout: raw } },
  });
  // A cutoff can consume more tokens than the entire input. Even a smaller measured gain is useful.
  function count(messages: unknown) {
    const wire = JSON.stringify(messages);
    if (wire.includes("ORIGINAL_RECORD")) return initialInput;
    if (wire.includes("runtime_writer_lookup_v1")) return secondCut ? initialInput : compacted + 300;
    if (wire.includes("semanticCheckpoint")) return compacted;
    return 6_000;
  }
  f.countInputTokens.mockImplementation(async input => ({
    inputTokens: input.modelStep === "capability.controls" ? count(input.messages) : 1_000,
    provider: "anthropic", model, profileId: "test", contextWindowTokens: 32_000, source: "provider_input_token_count",
  }));
  const allowances: unknown[] = [];
  const partial = controlsReply({ command: "must-not-run" }).text;
  f.invoke.mockImplementation(async input => {
    if (input.modelStep === "context.compact") {
      const envelope = readCompactionEnvelope(input.messages as readonly ChatMessage[]);
      expect(envelope.newSources).toMatchObject([{ sourceRef: executionId }]);
      expect(JSON.stringify(envelope.newSources)).toContain(fact);
      return { text: JSON.stringify({
        continuation: compactContinuation({ evidenceRefs: [executionId] }),
        sourceDigests: semanticCompactionReplacementSlots(envelope, () => "Records read. Output name omitted."),
      }), meta: {} };
    }
    expect(input.modelStep).toBe("capability.controls");
    allowances.push(allowance(input, count(input.messages)));
    if (allowances.length === 1) return cutoff(secondCut ? partial : "");
    const wire = JSON.stringify(input.messages);
    expect(wire).not.toContain("ORIGINAL_RECORD");
    expect(wire).not.toContain("must-not-run");
    if (allowances.length === 2) {
      expect(wire).not.toContain(fact);
      expect(JSON.stringify(input.format)).toContain("search_result_text");
      return { text: JSON.stringify({ decision: {
        action: "search_result_text", slot: "invocation_1", query: "output_name=",
      } }), meta: {} };
    }
    expect(runtimeCapsule(input.messages, "runtime_writer_lookup_v1")).toMatchObject({
      slot: "invocation_1", result: { status: "searched", matches: [{ field: "stdout", text: fact }] },
    });
    return secondCut ? cutoff(partial) : controlsReply({ command: "inspect verified.txt" });
  });
  const result = refineExecutionCapabilityInvocations(f.request, {
    head, call: activeEvidenceCall(head), capabilities: [descriptor], eligibleSessionArtifactPaths: [],
    steeringSnapshot: f.steering.snapshot(), invocations: [{
      capabilityId: descriptor.capabilityId, operationObjective: "Inspect the named output.",
      selectionControls: { cwd: "project" }, controlsEvidenceExecutionIds: [executionId],
    }],
  });
  if (secondCut) {
    await expect(result).rejects.toMatchObject({ code: "output_incomplete", providerOutputTokens: exhausted });
  } else {
    await expect(result).resolves.toMatchObject({
      disposition: "execute", invocations: [{ controls: { cwd: "project", command: "inspect verified.txt" } }],
    });
  }
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(input => input.modelStep)).toEqual([
    "capability.controls", "context.compact", "capability.controls", "capability.controls",
  ]);
  expect(allowances).toEqual([exhausted, 30_800 - compacted, secondCut ? exhausted : 30_500 - compacted]);
  const assignments = calls.filter(input => input.modelStep === "capability.controls")
    .map(input => runtimeCapsule(input.messages, "runtime_execution_capability_refinement_v1"));
  expect(assignments[0]).toMatchObject({ invocations: [{ controlsEvidenceExecutionIds: [executionId] }] });
  expect(assignments).toEqual([assignments[0], assignments[0], assignments[0]]);
  expect(f.ledger.current()).toEqual(head);
});
