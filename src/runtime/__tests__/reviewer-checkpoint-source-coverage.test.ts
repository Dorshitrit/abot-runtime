import { afterEach, beforeEach, expect, test } from "vitest";
import { buildCoreSkillReadContextMessages } from "../context/core-skill-read-context.js";
import { projectCanonicalCapabilityResultCompactionSources } from "../context/capability-result-compaction-source.js";
import { scanCompactionSources } from "../context/model-step-compaction-projection.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { createDependencyResultSource, createInheritedReportSource } from "../context/semantic-compaction/super-dependency-result-source.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import { createReviewerCheckpointSourceLookup } from "../steps/reviewer-decision/checkpoint-source-coverage.js";
import { createReviewerDecisionFormat } from "../steps/reviewer-decision/format.js";
import { projectReviewerReviewSnapshot } from "../steps/reviewer-decision/projection.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { activeCoreSkillCall, commitSkillFixture, createCoreSkillContextFixture } from "./support/core-skill-read-context-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("a bound Worker's Skill checkpoint is covered only by the exact guidance sent to the Reviewer", async () => {
  const f = await createCoreSkillContextFixture();
  const { ledger } = f;
  const request = deriveTestRequestExecutionScope(f.request, { runnerConfig: { ...f.request.runnerConfig,
    steps: { ...f.request.runnerConfig.steps, "worker.decision": { timeoutMs: 20_000 } } } });
  const commit = (command: unknown) => commitSkillFixture(ledger, command);
  await f.read();
  const worker = await f.open("worker");
  await commit({ authority: "active_role", type: "begin_capability_execution", callId: worker.callId,
    invocationAttempt: worker.activationCount, capabilityId: "inspect_document", declaredEffect: "observation",
    controlsJson: "{}", intent: "Inspect the source.", actionFingerprint: hash("inspect") });
  const execution = ledger.current().state.capabilityExecutions.at(-1)!;
  await commit({ authority: "runtime", type: "settle_capability_execution", callId: worker.callId,
    executionId: execution.executionId, outcome: "succeeded", observedEffect: "observation", summary: "Inspection complete.",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "inspect_document", output: "Inspection complete.", producedNewInformation: true } } });
  const head = ledger.current();
  const call = activeCoreSkillCall(ledger);
  const guidance = buildCoreSkillReadContextMessages(head, "delegate");
  const scopeId = `worker:${call.callId}:request-tool-results`;
  const skill = scanCompactionSources(guidance, scopeId, new Map())[0]!.source;
  const sources = [skill, ...projectCanonicalCapabilityResultCompactionSources({ head, callId: call.callId })];
  const store = request.contextCompactionStore!;
  store.registerSources(sources);
  store.commit({ kind: "runtime_semantic_compaction_checkpoint_v2", requestId: request.requestId,
    currentRequestFingerprint: hash(request.prompt), roleId: "worker", callId: call.callId, scopeId,
    objectiveFingerprint: hash(call.objective!), contextLane: "role_continuation", sourceRevision: head.revision,
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
    sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: "Verified source." })),
    continuation: createSuperContinuation("Review the inspection.") });
  f.invoke.mockImplementation(async input => workerFusedReply(input, { action: "return_result" }, "The source was inspected."));
  const report = await runWorkerDecision(request, {
    call, requestToolResults: f.toolResults(), capabilitySource: { ledger, head,
      binding: Object.freeze({ requestId: request.requestId, ledger, callId: call.callId, invocationAttempt: call.activationCount,
        capabilities: Object.freeze([]) }) },
  });
  if (report.action !== "return_result" || !report.workerReportBinding) throw new Error("expected_bound_worker_report");
  const rows = JSON.parse(report.result).evidence.requestToolResults.semanticCheckpoint.coveredSources;
  expect(rows.map((row: { sourceRef: string }) => row.sourceRef)).toContain(skill.sourceRef);
  await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: call.callId,
    outcome: "completed", summary: report.result, workerReportBinding: report.workerReportBinding });
  const result = ledger.current().state.results.at(-1)!;
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "reviewer",
    objective: request.prompt, dependencyResultRefs: [result.resultRef] });
  function project(skillGuidanceMessages: typeof guidance) {
    return projectReviewerReviewSnapshot({ requestId: request.requestId, requestObjective: request.prompt,
      call: activeCoreSkillCall(ledger), ledger, contextCompactionStore: store, referenceDataBudget: { maxTokens: 32_000 },
      skillGuidanceMessages, trace: false });
  }
  const complete = project(guidance);
  expect(complete.projectionComplete).toBe(true);
  expect(JSON.stringify(createReviewerDecisionFormat(complete).schema)).toContain('"pass"');
  const fact = complete.facts.find(row => row.factRef === result.resultRef)!;
  const projected = JSON.parse(fact.summary + (fact.summaryContinuation ?? ""));
  expect(projected.guidanceRefs).toEqual([skill.sourceRef]);
  expect(projected.executionRefs).toEqual([execution.executionId]);

  const changed = [{ role: "user" as const, content: guidance[0]!.content.replace("Project procedure", "Other procedure") }];
  expect(changed).not.toEqual(guidance);
  for (const messages of [[], changed]) {
    const partial = project(messages);
    expect(partial.projectionComplete).toBe(false);
    expect(JSON.stringify(createReviewerDecisionFormat(partial).schema)).not.toContain('"pass"');
  }
});

test("a report source must match every field its Reviewer result view admits", async () => {
  const f = await createCoreSkillContextFixture();
  await f.open("worker");
  await f.finish();
  const result = f.ledger.current().state.results.at(-1)!;
  expect(result.receipt).toBeDefined();
  const full = createDependencyResultSource(result);
  const inherited = createInheritedReportSource(result);
  const lookup = createReviewerCheckpointSourceLookup({ admittedResults: [result] });
  expect(lookup(inherited)).toEqual({ kind: "dependency", resultRef: result.resultRef });
  expect(lookup(full)).toBeUndefined();
  expect(lookup({ ...inherited, sourceFingerprint: hash("stale") })).toBeUndefined();
  expect(createReviewerCheckpointSourceLookup({ admittedResults: [] })(inherited)).toBeUndefined();
  const { receipt: _receipt, ...withoutReceipt } = result;
  const narrow = createReviewerCheckpointSourceLookup({ admittedResults: [withoutReceipt] });
  expect(narrow(createDependencyResultSource(withoutReceipt))).toEqual({ kind: "dependency", resultRef: result.resultRef });
  const withSteering = { ...withoutReceipt, steeringVersion: 4 };
  expect(createReviewerCheckpointSourceLookup({ admittedResults: [withSteering] })(createDependencyResultSource(withSteering))).toBeUndefined();
});
