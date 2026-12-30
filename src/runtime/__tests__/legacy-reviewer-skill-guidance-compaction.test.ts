import { afterEach, beforeEach, expect, test } from "vitest";
import { buildCoreSkillReadContextMessages } from "../context/core-skill-read-context.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { assertCoreSkillReadSource } from "../context/semantic-compaction/core-skill-read-source.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { assertSuperCompactionCheckpointIntegrity } from "../context/semantic-compaction/super-source-integrity.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { captureRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { restoreApprovalCompaction } from "../request/approval-wait/super-compaction-restore.js";
import {
  activeCoreSkillCall, commitSkillFixture, createCoreSkillContextFixture, CORE_SKILL_DOCUMENT,
} from "./support/core-skill-read-context-fixture.js";
import { COMPACTION_FACT } from "./support/semantic-compaction-contract-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test("Restoring a historical Reviewer checkpoint preserves the original root Skill identity", async () => {
  const f = await createCoreSkillContextFixture();
  await f.read();
  const skillGuidanceMessages = buildCoreSkillReadContextMessages(f.ledger.current(), "delegate");
  await commitSkillFixture(f.ledger, { authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "reviewer", objective: f.request.prompt });
  const call = activeCoreSkillCall(f.ledger);
  const head = f.ledger.current();
  const scopeId = `role:reviewer:${call.callId}:continuation`;
  const content = JSON.stringify(skillGuidanceMessages[0]);
  const sourceRef = `core-skill-read:skill-read-1:${CORE_SKILL_DOCUMENT.skillId}`;
  const sourceFingerprint = hash(content);
  const checkpoint = {
    kind: "runtime_semantic_compaction_checkpoint_v2" as const, scopeId,
    requestId: f.request.requestId, currentRequestFingerprint: hash(f.request.prompt),
    roleId: "reviewer", callId: call.callId, sourceRevision: head.revision,
    objectiveFingerprint: hash(call.objective!), contextLane: "role_continuation" as const,
    allowedConsumers: ["reviewer.decision"] as const,
    sourceDigests: [{ sourceRef, sourceFingerprint, digest: COMPACTION_FACT }],
    continuation: createSuperContinuation("Reviewed the supplied evidence."),
  };
  f.store.registerSources([{ sourceRef, content, sourceFingerprint }]);
  f.store.commit(checkpoint);
  const captured = captureRequestContextCompaction(f.store);
  await commitSkillFixture(f.ledger, { authority: "runtime", type: "return_child",
    callerCallId: call.parentCallId, childCallId: call.callId, outcome: "completed", summary: "Review complete.",
    receipt: { kind: "reviewer_verdict_v1", reviewerCallId: call.callId, callerCallId: call.parentCallId,
      reviewScopeId: `review:${call.callId}:r${head.revision}`, sourceRevision: head.revision, verdict: "pass", gaps: [] },
  });
  const worker = await f.open("worker");
  await commitSkillFixture(f.ledger, { authority: "active_role", type: "begin_capability_execution",
    callId: worker.callId, invocationAttempt: worker.activationCount, capabilityId: "fixture.save",
    declaredEffect: "mutation", intent: "Save the requested result.", controlsJson: "{}" });
  const restored = restoreApprovalCompaction({ snapshot: JSON.parse(JSON.stringify(captured)),
    ledgerCheckpoint: JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(f.ledger))),
    requestId: f.request.requestId, prompt: f.request.prompt, executionPolicy: f.request.executionPolicy });
  expect(restored.snapshot!()).toEqual(captured);
  expect(() => assertSuperCompactionCheckpointIntegrity({ requestId: f.request.requestId,
    prompt: f.request.prompt, head, store: restored, checkpoint })).not.toThrow();
  const changed = JSON.parse(JSON.stringify(captured));
  const stored = changed.sources.find((entry: { sourceRef: string }) => entry.sourceRef === sourceRef);
  stored.content = stored.content.replace(CORE_SKILL_DOCUMENT.name, "Tampered procedure");
  stored.sourceFingerprint = hash(stored.content);
  expect(() => restoreApprovalCompaction({ snapshot: changed,
    ledgerCheckpoint: captureRoleCallLedgerCheckpoint(f.ledger), requestId: f.request.requestId,
    prompt: f.request.prompt, executionPolicy: f.request.executionPolicy }))
    .toThrow("context_compaction_snapshot_source_incompatible");
});

test("A historical Reviewer checkpoint rejects an unrelated scope and changed captured Skill bytes", async () => {
  const f = await createCoreSkillContextFixture();
  await f.read();
  const message = buildCoreSkillReadContextMessages(f.ledger.current(), "delegate")[0]!;
  await commitSkillFixture(f.ledger, { authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "reviewer", objective: f.request.prompt });
  const call = activeCoreSkillCall(f.ledger);
  const content = JSON.stringify(message);
  const source = { sourceRef: `core-skill-read:skill-read-1:${CORE_SKILL_DOCUMENT.skillId}`,
    content, sourceFingerprint: hash(content) };
  const params = { source, record: JSON.parse(message.content), head: f.ledger.current(), scopeCall: call };
  expect(() => assertCoreSkillReadSource(params)).not.toThrow();
  expect(() => assertCoreSkillReadSource({ ...params, scopeCall: { ...call, parentCallId: "foreign-call" } }))
    .toThrow("context_compaction_skill_read_source_changed");
  const changedMessage = { ...message, content: message.content.replace(CORE_SKILL_DOCUMENT.name, "Changed name") };
  const changedContent = JSON.stringify(changedMessage);
  expect(() => assertCoreSkillReadSource({ ...params, record: JSON.parse(changedMessage.content),
    source: { ...source, content: changedContent, sourceFingerprint: hash(changedContent) } }))
    .toThrow("context_compaction_skill_read_source_changed");
});

test.each(["list_skills", "failed_read"] as const)("A historical Reviewer checkpoint may not restore direct %s discovery as guidance", async (operation) => {
  const f = await createCoreSkillContextFixture();
  const root = activeCoreSkillCall(f.ledger);
  await commitSkillFixture(f.ledger, { authority: "runtime", type: "record_skill_read", callId: root.callId,
    invocationAttempt: root.activationCount, steeringVersion: 0,
    operation: operation === "list_skills" ? operation : "read_skills",
    selectors: operation === "list_skills" ? [] : ["missing"],
    result: operation === "list_skills" ? { outcome: "completed", skills: [] }
      : { outcome: "failed", errorCode: "knowledge_skill_not_found", skills: [] },
  });
  const message = buildCoreSkillReadContextMessages(f.ledger.current())[0]!;
  expect(buildCoreSkillReadContextMessages(f.ledger.current(), "delegate")).toEqual([]);
  await commitSkillFixture(f.ledger, { authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "reviewer", objective: f.request.prompt });
  const content = JSON.stringify(message);
  expect(() => assertCoreSkillReadSource({
    source: { sourceRef: "core-skill-read:skill-read-1", content, sourceFingerprint: hash(content) },
    record: JSON.parse(message.content), head: f.ledger.current(), scopeCall: activeCoreSkillCall(f.ledger),
  })).toThrow("context_compaction_skill_read_source_changed");
});
