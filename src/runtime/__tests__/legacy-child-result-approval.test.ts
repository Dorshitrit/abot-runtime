import { afterEach, beforeEach, expect, test } from "vitest";
import { projectCompactionSourceInput } from "../context/compaction-source-input.js";
import { scanCompactionSources } from "../context/model-step-compaction-projection.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { captureRequestContextCompaction, type RequestContextCompactionSnapshot } from "../context/semantic-compaction/snapshot.js";
import { RETAINED_PREFIX, RETAINED_SUFFIX } from "../context/super-compaction/checkpoint-excerpts.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { captureRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { projectRoleChildReturnContext } from "../orchestration/role-calls/index.js";
import { restoreApprovalCompaction } from "../request/approval-wait/super-compaction-restore.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { buildPlannerCompletedChildMessages } from "../context/semantic-compaction/historical-planner-child.js";
import { buildSupervisorChildContinuationParts } from "../steps/supervisor-decision/resume.js";
import { commit, mixedWorkerFixture } from "./support/super-mixed-compaction-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const prompt = "Inspect the target.";
const counts = { authority: "runtime_observed", settledExecutionCount: 3, succeededExecutionCount: 3 };

async function parkedAfterReturn(planner: boolean, legacy: boolean) {
  const { ledger, call, checkpoint } = await mixedWorkerFixture(planner);
  const ownExecution = {
    ...counts, ...(legacy ? { succeededMutationCount: 0 } : {}), presenceEffect: "Counts for this call only.",
  };
  const summary = JSON.stringify({ kind: "runtime_worker_execution_report_v1", ownExecution, assessment: "Read target." });
  const returned = await ledger.apply({ expectedHead: ledger.current(), command: {
    authority: "runtime", type: "return_child", callerCallId: call.parentCallId!,
    childCallId: call.callId, outcome: "completed", summary,
  } });
  const resume = projectRoleChildReturnContext(ledger, returned);
  const head = ledger.current();
  const parent = head.state.calls.find(row => row.callId === call.parentCallId)!;
  const input = { resume, currentCallId: parent.callId, currentInvocationAttempt: parent.activationCount };
  const messages = planner
    ? [false, true].flatMap(plan => buildPlannerCompletedChildMessages(resume.completedChildren[0]!, parent.callId, plan))
    : buildSupervisorChildContinuationParts(input).flatMap(part => [...part.messages, ...(part.compactMessages ?? [])]);
  if (planner) await commit(ledger, { authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: parent.callId, outcome: "completed", summary: "Inspection finished." });
  await commit(ledger, { authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "worker", objective: "Save the result.", workingDirectory: "." });
  const next = ledger.current().state.calls.at(-1)!;
  await commit(ledger, { authority: "active_role", type: "begin_capability_execution", callId: next.callId,
    invocationAttempt: next.activationCount, capabilityId: "files.write", declaredEffect: "mutation",
    intent: "Save target.", controlsJson: "{}", actionFingerprint: hash("write") });
  const ledgerCheckpoint = captureRoleCallLedgerCheckpoint(ledger);
  const sourceRef = `child-result:${resume.returnedResultRef}`;
  const scopeId = `role:${parent.roleId}:${parent.callId}:continuation`;
  const restore = (content: string) => {
    const sourceFingerprint = hash(content);
    const digest = RETAINED_PREFIX + content + RETAINED_SUFFIX;
    const snapshot: RequestContextCompactionSnapshot = {
      kind: "request_context_compaction_v1", sources: [{ sourceRef, sourceFingerprint, content }],
      checkpoints: [{ ...checkpoint, roleId: parent.roleId, callId: parent.callId, scopeId,
        sourceRevision: head.revision, objectiveFingerprint: hash(prompt),
        allowedConsumers: planner ? ["planner.decision", "planner.graph"] : ["supervisor.decision", "supervisor.response"],
        sourceDigests: [{ sourceRef, sourceFingerprint, digest }],
        continuation: { ...checkpoint.continuation, evidenceRefs: [sourceRef] },
      }],
    };
    return restoreApprovalCompaction({ requestId: head.state.requestId, prompt,
      ledgerCheckpoint, snapshot, executionPolicy: resolveRequestExecutionPolicy() });
  };
  const handoff = createSuperResultHandoffProjection(head, parent, () => undefined);
  return { messages: messages.filter(message => message.role === "user"), handoff,
    ownExecution, sourceRef, scopeId, restore };
}

test.each(["supervisor", "planner"])("%s restores exact legacy child results and keeps their identity on rescan", async role => {
  const f = await parkedAfterReturn(role === "planner", true);
  expect(f.messages).toHaveLength(2);
  for (const message of f.messages) {
    // The old serializer appended the complete footprint in the report's original key order.
    const oldRecord = { ...JSON.parse(message.content), childOwnExecution: f.ownExecution };
    const oldMessage = { ...message, content: JSON.stringify(oldRecord) };
    const content = JSON.stringify(oldMessage);
    const store = f.restore(content);
    const before = captureRequestContextCompaction(store);
    const [entry] = scanCompactionSources([message], f.scopeId, new Map());
    expect(entry!.source).toEqual({ sourceRef: f.sourceRef, content, sourceFingerprint: hash(content) });
    store.registerSources([entry!.source]);
    const compacted = buildCheckpointMessage(store.get(f.scopeId)!);
    const visible = f.handoff.projectProviderMessages([message, compacted]);
    for (const text of [...visible.map(row => row.content), projectCompactionSourceInput(entry!.source).content]) {
      expect(text).not.toContain("succeededMutationCount");
      expect(text).toContain("Read target.");
      expect(text).toContain("succeededExecutionCount");
    }
    expect(captureRequestContextCompaction(store)).toEqual(before);

    // Recompute the source and checkpoint hashes too. Only the ledger can reject these changes.
    for (const altered of [
      { ...oldRecord, childOwnExecution: { ...f.ownExecution, succeededMutationCount: 1 } },
      { ...oldRecord, childOwnExecution: { ...f.ownExecution, succeededMutationCount: 1 },
        summary: oldRecord.summary.replace('"succeededMutationCount":0', '"succeededMutationCount":1') },
      { ...oldRecord, summary: oldRecord.summary.replace("Read target.", "Changed target.") },
    ]) {
      const changed = JSON.stringify({ ...message, content: JSON.stringify(altered) });
      expect(() => f.restore(changed)).toThrow("context_compaction_snapshot_source_incompatible");
    }
  }
});

test("authored mentions of the retired field and unrelated metadata are preserved", async () => {
  const f = await parkedAfterReturn(false, false);
  const message = f.messages[0]!;
  const content = JSON.stringify({ ...JSON.parse(message.content),
    summary: JSON.stringify({ kind: "runtime_worker_execution_report_v1",
      assessment: "Inspect succeededMutationCount.", evidence: { succeededMutationCount: 3 } }) });
  const input = { role: "user" as const, content };
  expect(f.handoff.projectProviderMessages([input])).toEqual([input]);
  const source = { sourceRef: f.sourceRef, content: JSON.stringify(input), sourceFingerprint: hash(JSON.stringify(input)) };
  expect(projectCompactionSourceInput(source)).toEqual(source);
});

test("a pasted child report outside the bound return stays byte-identical", async () => {
  const f = await parkedAfterReturn(false, true);
  const record = JSON.parse(f.messages[0]!.content);
  const copies = [
    { ...record, resultRef: "unrelated" },
    { ...record, callerCallId: "another-caller" },
    { ...record, summary: record.summary.replace("Read target.", "User text.") },
  ].map(row => ({ role: "user" as const, content: JSON.stringify(row) }));
  expect(f.handoff.projectProviderMessages(copies)).toEqual(copies);
});

test.each(["supervisor", "planner"])("%s keeps current child returns byte-identical", async role => {
  const f = await parkedAfterReturn(role === "planner", false);
  for (const message of f.messages) {
    const content = JSON.stringify(message);
    const store = f.restore(content);
    expect(store.materializeSource(f.sourceRef, hash(content))?.content).toBe(content);
    expect(f.handoff.projectProviderMessages([message])).toEqual([message]);
  }
});
