import { afterEach, beforeEach, expect, test } from "vitest";
import { assertSuperCompactionCheckpointIntegrity } from "../context/semantic-compaction/super-source-integrity.js";
import { buildCoreSkillReadContextMessages } from "../context/core-skill-read-context.js";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { captureRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { restoreApprovalCompaction } from "../request/approval-wait/super-compaction-restore.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  activeCoreSkillCall, commitSkillFixture, createCoreSkillContextFixture, CORE_SKILL_DOCUMENT,
} from "./support/core-skill-read-context-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("snapshot and approval restore retain both execution digests and the unchanged shared Skill source", async () => {
  const f = await fixture();
  const snapshot = JSON.parse(JSON.stringify(captureRequestContextCompaction(f.store)));
  expect(snapshot.sources.filter((source: { sourceRef: string }) => source.sourceRef === f.skillSource.sourceRef)).toHaveLength(1);
  const restored = restoreRequestContextCompaction(snapshot);
  const ledgerCheckpoint = await parkApproval(f);
  const approval = restoreApprovalCompaction({
    snapshot, ledgerCheckpoint: JSON.parse(JSON.stringify(ledgerCheckpoint)),
    requestId: f.request.requestId, prompt: f.request.prompt, executionPolicy: f.request.executionPolicy,
  });
  for (const store of [restored, approval]) {
    expect(captureRequestContextCompaction(store)).toEqual(snapshot);
    expect(store.materializeSource(f.skillSource.sourceRef, f.skillSource.sourceFingerprint)).toEqual(f.skillSource);
    for (const worker of f.workers) {
      expect(store.get(worker.checkpoint.scopeId)).toEqual(worker.checkpoint);
      expect(store.materializeSource(worker.executionId, worker.source.sourceFingerprint)).toEqual(worker.source);
    }
  }
  const ledger = createRoleCallLedger({ requestId: f.request.requestId,
    policy: createRequestRoleCallPolicy(f.request.executionPolicy), checkpoint: ledgerCheckpoint });
  const pending = ledger.current().state.capabilityExecutions.at(-1)!;
  await commitSkillFixture(ledger, { authority: "runtime", type: "settle_capability_execution",
    callId: pending.callId, executionId: pending.executionId, outcome: "succeeded",
    summary: "Approved save completed.", exactResult: { kind: "generic_capability_result_v1",
      authority: "capability_adapter", status: "executed", ok: true, payload: { saved: true } },
  });
  await commitSkillFixture(ledger, { authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: pending.callId, outcome: "completed", summary: "Approved save completed." });
  expect(ledger.current().state.results.find(result => result.producerCallId === f.call.callId)?.receipt)
    .toMatchObject({ kind: "reviewer_verdict_v1", verdict: "pass", reviewerCallId: f.call.callId });
  for (const worker of f.workers) {
    assertSuperCompactionCheckpointIntegrity({ requestId: f.request.requestId,
      prompt: f.request.prompt, head: ledger.current(), store: approval, checkpoint: worker.checkpoint });
  }
});

test.each(["skill", "execution"] as const)("a missing or mismatched shared %s source blocks restore", async kind => {
  const f = await fixture();
  const selected = kind === "skill" ? f.skillSource : f.workers[0]!.source;
  const snapshot = captureRequestContextCompaction(f.store);
  expect(() => restoreRequestContextCompaction({ ...snapshot,
    sources: snapshot.sources.filter(source => source.sourceRef !== selected.sourceRef),
  })).toThrow("context_compaction_snapshot_source_missing");
  expect(() => restoreRequestContextCompaction({ ...snapshot,
    checkpoints: snapshot.checkpoints.map(checkpoint => ({ ...checkpoint,
      sourceDigests: checkpoint.sourceDigests.map(digest => digest.sourceRef === selected.sourceRef
        ? { ...digest, sourceFingerprint: hash("wrong bytes") } : digest),
    })),
  })).toThrow("context_compaction_snapshot_source_missing");
});

test("invalid shared Skill bytes are rejected even though Skill digests are not execution evidence", async () => {
  const f = await fixture();
  const saved = captureRequestContextCompaction(f.store);
  const content = f.skillSource.content.replace(CORE_SKILL_DOCUMENT.name, "Tampered root procedure");
  const changedSource = { ...f.skillSource, content, sourceFingerprint: hash(content) };
  const changed = {
    ...saved, sources: saved.sources.map((source) => source.sourceRef === f.skillSource.sourceRef ? changedSource : source),
    checkpoints: saved.checkpoints.map((checkpoint) => ({ ...checkpoint,
      sourceDigests: checkpoint.sourceDigests.map((digest) => digest.sourceRef === changedSource.sourceRef
        ? { ...digest, sourceFingerprint: changedSource.sourceFingerprint } : digest),
    })),
  };
  const restored = restoreRequestContextCompaction(changed);
  expect(() => assertSuperCompactionCheckpointIntegrity({ requestId: f.request.requestId,
    prompt: f.request.prompt, head: f.ledger.current(), store: restored, checkpoint: changed.checkpoints[0]! }))
    .toThrow("context_compaction_skill_read_source_changed");
  const ledgerCheckpoint = await parkApproval(f);
  expect(() => restoreApprovalCompaction({ snapshot: changed,
    ledgerCheckpoint, requestId: f.request.requestId,
    prompt: f.request.prompt, executionPolicy: f.request.executionPolicy,
  })).toThrow("context_compaction_snapshot_source_incompatible");
});

test("duplicate execution digests are rejected on snapshot restore", async () => {
  const f = await fixture();
  const snapshot = captureRequestContextCompaction(f.store);
  const first = snapshot.checkpoints[0]!;
  const duplicated = { ...first, sourceDigests: [...first.sourceDigests, first.sourceDigests[1]!] };
  expect(() => restoreRequestContextCompaction({ ...snapshot, checkpoints: [duplicated] }))
    .toThrow("context_compaction_checkpoint_source_invalid");
});

async function parkApproval(f: Awaited<ReturnType<typeof fixture>>) {
  const sourceRevision = f.ledger.current().revision;
  await commitSkillFixture(f.ledger, { authority: "runtime", type: "return_child",
    callerCallId: f.call.parentCallId, childCallId: f.call.callId, outcome: "completed", summary: "Review completed.",
    receipt: { kind: "reviewer_verdict_v1", reviewerCallId: f.call.callId, callerCallId: f.call.parentCallId,
      reviewScopeId: `review:${f.call.callId}:r${sourceRevision}`, sourceRevision, verdict: "pass", gaps: [] },
  });
  const worker = await f.open("worker");
  await commitSkillFixture(f.ledger, { authority: "active_role", type: "begin_capability_execution",
    callId: worker.callId, invocationAttempt: worker.activationCount, capabilityId: "fixture.save",
    declaredEffect: "mutation", intent: "Save the approved result.", controlsJson: "{}" });
  return captureRoleCallLedgerCheckpoint(f.ledger);
}

async function fixture() {
  const f = await createCoreSkillContextFixture();
  await f.read();
  const skillMessage = buildCoreSkillReadContextMessages(f.ledger.current(), "delegate")[0]!;
  const content = JSON.stringify(skillMessage);
  const skillSource = { sourceRef: `core-skill-read:skill-read-1:${CORE_SKILL_DOCUMENT.skillId}`,
    content, sourceFingerprint: hash(content) };
  f.store.registerSources([skillSource]);
  const workers = [];
  for (let index = 0; index < 2; index++) {
    const worker = await f.open("worker");
    await commitSkillFixture(f.ledger, { authority: "active_role", type: "begin_capability_execution",
      callId: worker.callId, invocationAttempt: worker.activationCount, capabilityId: "fixture.inspect",
      declaredEffect: "observation", intent: "Inspect the assigned target.", controlsJson: "{}",
    });
    const executionId = f.ledger.current().state.capabilityExecutions.at(-1)!.executionId;
    await commitSkillFixture(f.ledger, { authority: "runtime", type: "settle_capability_execution",
      callId: worker.callId, executionId, outcome: "succeeded",
      summary: `Worker ${index + 1} observed the target.`, content: `RAW_WORKER_${index + 1}_EVIDENCE`,
      exactResult: { kind: "generic_capability_result_v1", authority: "capability_adapter",
        status: "executed", ok: true, payload: { observed: `target-${index + 1}` } },
    });
    const head = f.ledger.current();
    const view = projectRequestToolResults({ ledger: f.ledger, head, callId: worker.callId, modelStep: "worker.decision" });
    const source = createCapabilityResultCompactionSource(view.results.find((result) => result.executionId === executionId)!);
    f.store.registerSources([source]);
    const checkpoint = {
      kind: "runtime_semantic_compaction_checkpoint_v2" as const, requestId: f.request.requestId,
      currentRequestFingerprint: hash(f.request.prompt), roleId: "worker", callId: worker.callId,
      objectiveFingerprint: hash(worker.objective!), contextLane: "role_continuation" as const,
      scopeId: `worker:${worker.callId}:request-tool-results`, sourceRevision: head.revision,
      allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
      sourceDigests: [
        { sourceRef: skillSource.sourceRef, sourceFingerprint: skillSource.sourceFingerprint, digest: "SHARED_SKILL_GUIDANCE" },
        { sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: `WORKER_${index + 1}_OBSERVED_TARGET` },
      ],
      continuation: createSuperContinuation(`Private Worker ${index + 1} handoff.`),
    };
    f.store.commit(checkpoint);
    const resume = await f.finish();
    workers.push({ callId: worker.callId, executionId, source, checkpoint, resultRef: resume.returnedResultRef });
  }
  await commitSkillFixture(f.ledger, { authority: "active_role", type: "open_child",
    callerCallId: "call-1", roleId: "reviewer", objective: f.request.prompt,
    dependencyResultRefs: workers.map(({ resultRef }) => resultRef),
  });
  const call = activeCoreSkillCall(f.ledger);
  return { ...f, call, workers, skillSource };
}
