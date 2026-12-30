import { afterEach, beforeEach, expect, test } from "vitest";
import { readInvalidOutputCapsules } from "./support/invalid-output-request.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { scanCompactionSources } from "../context/model-step-compaction-projection.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import type { RoleCallLedgerHead } from "../orchestration/role-calls/contracts.js";
import { buildCompletedSupervisorChildContinuationParts } from "../steps/supervisor-decision/resume.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";
import { completedWorkerReportFixture } from "./support/dependency-result-compaction-fixture.js";
import { workerReportCheckpointDigestFixture } from "./support/worker-report-checkpoint-digests-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

function projection(head: RoleCallLedgerHead) {
  return createSuperResultHandoffProjection(head, head.state.calls[0]!, () => undefined);
}

async function fixture(bound = true) {
  const { ledger, requestId } = await completedWorkerReportFixture({ content: "Observed.", retainWorkerReportBinding: bound });
  const head = ledger.current();
  const parts = buildCompletedSupervisorChildContinuationParts(head).at(-1)!;
  const message = parts.messages.at(-1)!;
  if (message.role !== "user") throw new Error("Expected a child result.");
  const child = JSON.parse(message.content);
  return { ledger, requestId, head, parts, message, child, report: JSON.parse(child.summary) };
}

test("only the inner explanation is omitted from both direct views, including after ledger restore", async () => {
  const { ledger, requestId, head, parts } = await fixture();
  // Approval restoration requires a later call parked on a pending execution.
  const callerCallId = head.state.activeCallId!;
  await commitDependencyCommand(ledger, { authority: "active_role", type: "open_child", callerCallId,
    roleId: "worker", objective: "Save the observation." });
  const pending = ledger.current().state.calls.at(-1)!;
  await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution",
    callId: pending.callId, invocationAttempt: pending.activationCount, capabilityId: "source.write",
    declaredEffect: "mutation", intent: "Save the result.", controlsJson: "{}", actionFingerprint: hash("save") });
  const checkpoint = captureRoleCallLedgerCheckpoint(ledger);
  const restored = restoreRoleCallLedgerCheckpoint(structuredClone(checkpoint), { requestId, policy: head.policy });
  await commitDependencyCommand(restored, { authority: "runtime", type: "settle_capability_execution",
    callId: pending.callId, executionId: restored.current().state.capabilityExecutions.at(-1)!.executionId,
    outcome: "succeeded", summary: "Saved.", exactResult: { kind: "generic_capability_result_v1",
      authority: "capability_adapter", status: "executed", ok: true, payload: { saved: true } } });
  await commitDependencyCommand(restored, { authority: "runtime", type: "return_child", callerCallId,
    childCallId: pending.callId, outcome: "completed", summary: "Saved." });
  const canonical = head.state.results[0]!.summary;
  const { evidence, ownExecution, ...report } = JSON.parse(canonical);
  const { presenceEffect, ...counts } = ownExecution;
  expect(presenceEffect).toEqual(expect.any(String));
  expect(counts).toMatchObject({ settledExecutionCount: 1, succeededExecutionCount: 1 });
  for (const source of [head, restored.current()]) {
    const handoff = projection(source);
    for (const messages of [parts.messages, parts.compactMessages!]) {
      const original = messages.at(-1)!;
      const before = JSON.parse(original.content);
      const visible = handoff.projectProviderMessages(messages);
      expect(visible.slice(0, -1)).toEqual(messages.slice(0, -1));
      const row = JSON.parse(visible.at(-1)!.content);
      expect(row).toEqual({ ...before, summary: expect.any(String), evidence });
      expect(JSON.parse(row.summary)).toEqual({ ...report, ownExecution: counts, dependencyResultRefs: [] });
      expect(row.childOwnExecution).toEqual(ownExecution);
      expect(Object.keys(row).indexOf("childOwnExecution")).toBeGreaterThan(Object.keys(row).indexOf("workReceipt"));
      expect(visible.at(-1)!.content.length).toBeLessThan(original.content.length);
      const [entry] = scanCompactionSources([original], "role:supervisor:call-1:continuation", new Map());
      const input = handoff.forCompaction([entry!.source])(entry!.source);
      expect(JSON.parse(input.content).content).toBe(original.content);
      expect(JSON.parse(original.content).summary).toBe(canonical);
    }
    expect(source.state.results[0]!.summary).toBe(canonical);
  }
  expect(captureRoleCallLedgerCheckpoint(ledger)).toEqual(checkpoint);
});

test("missing, divergent or unverified closings and altered receipts preserve the full explanation", async () => {
  const { head, message, child, report } = await fixture();
  const handoff = projection(head);
  const original = report.ownExecution;
  for (const changes of [
    { childOwnExecution: undefined },
    { childOwnExecution: { ...original, presenceEffect: original.presenceEffect + " " } },
    { childOwnExecution: { ...original, authority: "accepted_model_judgment" } },
    { childOwnExecution: { ...original, succeededExecutionCount: 0 } },
    { workReceipt: undefined },
    { workReceipt: { ...child.workReceipt, sourceRevision: 0 } },
    { workLineage: { ...child.workLineage, capabilityExecutionIds: [] } },
    { steeringVersion: 17 },
    { summaryReference: { resultRef: child.resultRef } },
    { summaryProjection: { kind: "compacted_result_handoff" } },
  ]) {
    const input = { ...message, content: JSON.stringify({ ...child, ...changes }) };
    const [visible] = handoff.projectProviderMessages([input]);
    expect(JSON.parse(JSON.parse(visible!.content).summary).ownExecution).toEqual(original);
  }
  const early = { ...message, content: JSON.stringify({ childOwnExecution: original, ...child }) };
  const [outOfOrder] = handoff.projectProviderMessages([early]);
  expect(JSON.parse(JSON.parse(outOfOrder!.content).summary).ownExecution).toEqual(original);
  const state = head.state;
  for (const candidate of [
    { ...state, results: state.results.map(result => ({ ...result })) },
    { ...state, capabilityExecutions: state.capabilityExecutions.map(op => ({ ...op, outcome: "failed" as const })) },
  ]) {
    const [unverified] = projection({ ...head, state: candidate }).projectProviderMessages([message]);
    expect(JSON.parse(JSON.parse(unverified!.content).summary).ownExecution).toEqual(original);
  }
  const unbound = await fixture(false);
  expect(projection(unbound.head).projectProviderMessages([unbound.message])).toEqual([unbound.message]);
});

test.each(["single", "own"] as const)("a %s checkpoint only qualifies for one own action, never for inherited work", async mode => {
  const { firstResult, secondResult, supervisorInput, secondInput } = await workerReportCheckpointDigestFixture(undefined, mode);
  if (!Array.isArray(supervisorInput.messages)) throw new Error("Expected Supervisor messages");
  const rows = supervisorInput.messages.flatMap(message => {
    if (message.role !== "user") return [];
    try { return [JSON.parse(message.content)]; } catch { return []; }
  });
  for (const result of [firstResult, secondResult]) {
    const stored = JSON.parse(result.summary).ownExecution;
    const { presenceEffect, ...counts } = stored;
    const row = rows.find(item => item.kind === "runtime_child_result" && item.resultRef === result.resultRef);
    expect(row.childOwnExecution).toEqual(stored);
    expect(presenceEffect).toEqual(expect.any(String));
    const inner = JSON.parse(row.summary).ownExecution;
    expect(inner).toEqual(mode === "single" && result === firstResult ? counts : stored);
  }
  expect(JSON.parse(secondResult.summary).ownExecution.settledExecutionCount).toBe(0);
  const { presenceEffect, ...counts } = JSON.parse(firstResult.summary).ownExecution;
  const prior = readInvalidOutputCapsules(secondInput, "runtime_request_tool_results_v1")
    .find(packet => packet.source === "previous_worker");
  expect(JSON.stringify(secondInput.messages)).not.toContain(presenceEffect);
  expect(JSON.parse(prior!.dependencyResults[0].summary).ownExecution).toEqual(counts);
});
