import { expect, test } from "vitest";
import { projectHistoricalExecutionResult } from "../context/session-memory/visible-execution-history.js";
import { createCapabilityResultCompactionSource, matchesCapabilityResultSource } from "../context/capability-result-compaction-source.js";
import { projectCompactionSourceInput } from "../context/compaction-source-input.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { captureRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { restoreApprovalCompaction } from "../request/approval-wait/super-compaction-restore.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { commit, mixedWorkerFixture } from "./support/super-mixed-compaction-fixture.js";

const receipt = {
  executionId: "old-execution", callId: "call-1", invocationAttempt: 1, capabilityId: "example",
  outcome: "succeeded", observedEffect: "observation",
  adapterResult: {
    kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed", ok: true,
    payload: { outcome: "succeeded", observedEffect: "observation", content: "Exact prior evidence" },
  },
} as const;

test("old native fallback labels stay out of history and compactor input without altering the stored receipt", () => {
  const history = { ...receipt, representation: "original" };
  const { observedEffect: _old, adapterResult, ...visible } = receipt;
  const result = { ...visible, adapterResult: { ...adapterResult,
    payload: { outcome: "succeeded", content: "Exact prior evidence" } } };
  expect(projectHistoricalExecutionResult(history)).toEqual({ ...result, representation: "original" });
  const source = createCapabilityResultCompactionSource(receipt);
  const projected = createCapabilityResultCompactionSource(result);
  expect(projectCompactionSourceInput(source)).toEqual(projected);
  expect(matchesCapabilityResultSource(source, projected)).toBe(true);
  expect(matchesCapabilityResultSource(source, createCapabilityResultCompactionSource({
    ...result, adapterResult: { ...result.adapterResult, payload: { outcome: "succeeded", content: "Changed" } },
  }))).toBe(false);
  expect(JSON.parse(source.content)).toEqual(receipt);
  const compacted = { ...visible, representation: "compacted", summary: "Prior evidence" };
  expect(projectHistoricalExecutionResult({ ...compacted, observedEffect: "mutation" })).toEqual(compacted);
});

test("history keeps the original text and plugin-owned metadata even if they name the retired field", () => {
  const original = { ...receipt, representation: "original", adapterResult: {
    kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
    result: { tool: "example", ok: true, content: "observedEffect", data: { observedEffect: "customer value" } },
  } };
  const { observedEffect: _old, ...expected } = original;
  expect(projectHistoricalExecutionResult(original)).toEqual(expected);
});

test("SUPER authenticates a pre-removal approval and reuses its original compacted sources", async () => {
  const { ledger, call, store, checkpoint } = await mixedWorkerFixture();
  await commit(ledger, {
    authority: "active_role", type: "begin_capability_execution", callId: call.callId,
    invocationAttempt: call.activationCount, capabilityId: "files.write", declaredEffect: "mutation",
    intent: "Save target.", controlsJson: "{}", actionFingerprint: hash("write"),
  });
  const ledgerCheckpoint = structuredClone(captureRoleCallLedgerCheckpoint(ledger));
  for (const row of ledgerCheckpoint.state.capabilityExecutions) {
    Object.assign(row, { observedEffect: row.status === "running" ? null : "observation" });
  }
  const snapshot = structuredClone(captureRequestContextCompaction(store));
  for (const source of snapshot.sources) {
    if (!source.sourceRef.startsWith("capability-execution-")) continue;
    const { executionId, callId, invocationAttempt, capabilityId, declaredEffect, outcome, ...rest } = JSON.parse(source.content);
    const content = JSON.stringify({ executionId, callId, invocationAttempt, capabilityId, declaredEffect,
      outcome, observedEffect: "observation", ...rest });
    Object.assign(source, { content, sourceFingerprint: hash(content) });
    Object.assign(snapshot.checkpoints[0]!.sourceDigests.find(digest => digest.sourceRef === source.sourceRef)!,
      { sourceFingerprint: hash(content) });
  }
  const input = { requestId: ledger.current().state.requestId, prompt: "Inspect the target.",
    ledgerCheckpoint, snapshot, executionPolicy: resolveRequestExecutionPolicy() };
  const restored = restoreApprovalCompaction(input);
  expect(restored.get(checkpoint.scopeId)?.sourceDigests).toEqual(snapshot.checkpoints[0]!.sourceDigests);
  const first = snapshot.sources.find(source => source.sourceRef.startsWith("capability-execution-"))!;
  const projected = projectCompactionSourceInput(first);
  expect(projected.content).not.toContain("observedEffect");
  expect(projected.content).toContain("Target evidence.");
  const content = first.content.replace("Target evidence.", "Tampered evidence.");
  Object.assign(first, { content, sourceFingerprint: hash(content) });
  Object.assign(snapshot.checkpoints[0]!.sourceDigests.find(digest => digest.sourceRef === first.sourceRef)!,
    { sourceFingerprint: hash(content) });
  expect(() => restoreApprovalCompaction(input)).toThrow("context_compaction_snapshot_source_incompatible");
});
