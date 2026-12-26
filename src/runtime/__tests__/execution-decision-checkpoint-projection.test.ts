import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { createConsumerCheckpointBudgetMeasurement } from "../context/semantic-compaction/consumer-checkpoint-budget.js";
import type { SemanticCompactionCheckpoint } from "../context/semantic-compaction/contracts.js";
import type { RegisteredToolCapabilityResult } from "../orchestration/capability-adapters/result.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { createDecisionCheckpointProjection } from "../steps/execution-agent/decision-checkpoint-projection.js";
import { createRequestedSourceExcerpts } from "../steps/execution-agent/requested-source-excerpts.js";
import { createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

async function fixture() {
  const f = await createControlsEvidenceFixture();
  await f.addResult("original observations");
  const base = f.ledger.current();
  const first = base.state.capabilityExecutions[0]!;
  const content = "Private field: abc\nRelease Channel: " + "x".repeat(40_000) + "\nBuild Number: 12B";
  const exactResult: RegisteredToolCapabilityResult = {
    kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
    result: { tool: "reader", ok: true, content, producedNewInformation: true, data: { ticket: "raw-ticket" } },
  };
  const executions = ["first", "second"].map(executionId => ({ ...first, executionId, exactResult }));
  const head = { ...base, state: { ...base.state, capabilityExecutions: executions } };
  const sources = executions.map(row => buildExecutionCapabilityResultSource(head, row));
  const checkpoint: SemanticCompactionCheckpoint = {
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: head.state.requestId, callId: first.callId,
    roleId: "supervisor", scopeId: "fixture", contextLane: "role_continuation", allowedConsumers: ["execution.decision"],
    sourceRevision: head.revision, objectiveFingerprint: "objective", currentRequestFingerprint: "request",
    sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: "Recorded." })),
    continuation: compactContinuation(),
  };
  const select = createRequestedSourceExcerpts("Check release channel and BUILD NUMBER", checkpoint.scopeId, executions, sources);
  const projection = createDecisionCheckpointProjection(checkpoint.requestId, first.callId, sources, undefined, select);
  return { projection, checkpoint, carrier: buildCheckpointMessage(checkpoint) };
}

test("only requested complete fields from verified result text compete for optional space", async () => {
  const { projection, checkpoint, carrier } = await fixture();
  projection.bindProviderCheckpoint(carrier, checkpoint);
  const plan = projection.projectOptionalProviderContext([carrier])!;
  expect(plan.rowCount).toBe(2);
  expect(plan.render(0)).toEqual([carrier]);
  const expected = checkpoint.sourceDigests.map(({ sourceRef }) => ({ sourceRef, text: "Build Number: 12B" }));
  expect(JSON.parse(plan.render(1)[1]!.content).excerpts).toEqual(expected.slice(0, 1));
  expect(JSON.parse(plan.render(2)[1]!.content).excerpts).toEqual(expected);
  expect(plan.render(2)[0]).toBe(carrier);
  expect(JSON.stringify(plan.render(2))).not.toContain("raw-ticket");

  let fixed: readonly ChatMessage[] = [];
  const measure = createConsumerCheckpointBudgetMeasurement(async messages => {
    fixed = messages;
    return { fixedInputTokens: 1000, targetInputTokens: 25_000, availableInputTokens: 26_704 };
  }, (candidate, capture) => {
    const message = buildCheckpointMessage(candidate);
    projection.bindProviderCheckpoint(message, candidate);
    capture(message);
    return [message];
  }, projection.projectFixedCheckpointEvidence);
  await measure!(checkpoint);
  expect(fixed).toEqual(plan.render(2).slice(1));
});

test("excerpts require this request's bound checkpoint and a matching source absent from raw results", async () => {
  const { projection, checkpoint, carrier } = await fixture();
  for (const change of [{ requestId: "other" }, { callId: "other" }, { scopeId: "old" }]) {
    projection.bindProviderCheckpoint(carrier, { ...checkpoint, ...change });
    expect(projection.projectOptionalProviderContext([carrier])).toBeUndefined();
  }
  const changed = { ...checkpoint, sourceDigests: [
    { ...checkpoint.sourceDigests[0]!, sourceFingerprint: "unrelated" }, checkpoint.sourceDigests[1]!,
  ] };
  const bound = buildCheckpointMessage(changed);
  projection.bindProviderCheckpoint(bound, changed);
  expect(projection.projectOptionalProviderContext([{ ...bound }])).toBeUndefined();
  const visible: ChatMessage = { role: "tool", toolName: "runtime_capability", toolCallId: "second", content: "raw" };
  expect(projection.projectOptionalProviderContext([bound, visible])).toBeUndefined();
  const plan = projection.projectOptionalProviderContext([bound])!;
  expect(plan.rowCount).toBe(1);
  expect(JSON.parse(plan.render(1)[1]!.content).excerpts).toEqual([
    { sourceRef: "tool-result:second", text: "Build Number: 12B" },
  ]);
});
