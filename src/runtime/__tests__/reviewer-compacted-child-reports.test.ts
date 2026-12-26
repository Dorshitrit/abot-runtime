import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRequestContextCompactionStore, createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { projectSelectedDependencyResultSources } from "../context/semantic-compaction/super-dependency-result-source.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import { plannerDependencyFixture } from "./support/planner-dependency-compaction-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { projectRoleChildReturnContext } from "../orchestration/role-calls/child-return.js";
import { createReviewerDecisionFormat } from "../steps/reviewer-decision/format.js";
import { projectReviewerModelContext } from "../steps/reviewer-decision/model-context.js";
import { projectReviewerReviewSnapshot } from "../steps/reviewer-decision/projection.js";
import { dependencyResultCompactionFixture, DEPENDENCY_BODY_MARKER, UNSELECTED_RESULT_MARKER } from "./support/dependency-result-compaction-fixture.js";
import { buildSupervisorChildContinuationParts } from "../steps/supervisor-decision/resume.js";
import { activeCoreSkillCall, commitSkillFixture, createCoreSkillContextFixture } from "./support/core-skill-read-context-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const reportBody = "FOLLOWUP_WORKER_REPORT_BODY";
const legacyReport = JSON.stringify({kind: "runtime_worker_execution_report_v1", assessment: reportBody});
const compactedReport = "COMPACTED_WORKER_REPORT_INCLUDING_DEPENDENCY";

async function reviewerOfChild(selectDependency: boolean, forgeSource = false) {
  const f = await createCoreSkillContextFixture();
  await f.open("worker");
  const first = await f.finish();
  await commitSkillFixture(f.ledger, {authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "worker", objective: "Check the selected prior result.", workingDirectory: ".",
    dependencyResultRefs: [first.returnedResultRef]});
  const worker = activeCoreSkillCall(f.ledger);
  const returned = await f.ledger.apply({expectedHead: f.ledger.current(), command: {
    authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: worker.callId,
    outcome: "completed", summary: legacyReport,
  }});
  const resume = projectRoleChildReturnContext(f.ledger, returned);
  const supervisor = f.ledger.current().state.calls.find(frame => frame.callId === resume.callerCallId)!;
  const parts = buildSupervisorChildContinuationParts({
    resume, currentCallId: supervisor.callId, currentInvocationAttempt: supervisor.activationCount,
  });
  const message = parts.flatMap(part => part.messages).find(candidate =>
    candidate.role === "user" && JSON.parse(candidate.content).resultRef === resume.returnedResultRef)!;
  const original = JSON.stringify(message);
  expect(original).toContain(reportBody);
  const content = forgeSource ? original.replace(reportBody, "FORGED_WORKER_REPORT") : original;
  const source = {sourceRef: "child-result:" + resume.returnedResultRef, sourceFingerprint: hash(content), content};
  const store = createRequestContextCompactionStore();
  store.registerSources([source]);
  store.commit({
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: f.request.requestId, currentRequestFingerprint: hash(f.request.prompt),
    callId: supervisor.callId, roleId: "supervisor", contextLane: "role_continuation", objectiveFingerprint: hash(f.request.prompt),
    scopeId: "role:supervisor:" + supervisor.callId + ":continuation", sourceRevision: f.ledger.current().revision,
    allowedConsumers: ["supervisor.decision", "supervisor.response"],
    sourceDigests: [{sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: compactedReport}],
    continuation: createSuperContinuation("Review the reported work."),
  });
  const selected = selectDependency ? [first.returnedResultRef, resume.returnedResultRef] : [resume.returnedResultRef];
  await commitSkillFixture(f.ledger, {authority: "active_role", type: "open_child", callerCallId: supervisor.callId,
    roleId: "reviewer", objective: f.request.prompt, dependencyResultRefs: selected});
  const call = f.ledger.current().state.calls.at(-1)!;
  const snapshot = projectReviewerReviewSnapshot({requestId: f.request.requestId, requestObjective: f.request.prompt, ledger: f.ledger, call,
    contentBudget: {maxTokens: 10_000}, contextCompactionStore: store, trace: false});
  const model = projectReviewerModelContext(snapshot, call);
  return {content: [...model.referenceMessages.map(item => item.content), model.prompt].join("\n"),
    selected, audit: JSON.parse(model.prompt) as {dependencySubjects: Array<{resultRef: string; summary: string}>}};
}

test.each([true, false])("a private Supervisor digest is excluded regardless of the Reviewer's dependencies (%s)", async selected => {
  const probe = await reviewerOfChild(selected);
  expect(probe.audit.dependencySubjects.map(subject => subject.resultRef)).toEqual(probe.selected);
  expect(probe.content).not.toContain(compactedReport);
  expect(probe.audit.dependencySubjects.at(-1)!.summary).toBe(legacyReport);
  expect(probe.content.split(reportBody).length - 1).toBe(1);
});

test("an unreadable private Supervisor source cannot affect the delegated review", async () => {
  const probe = await reviewerOfChild(true, true);
  expect(probe.content).not.toContain(compactedReport);
  expect(probe.content).not.toContain("FORGED_WORKER_REPORT");
  expect(probe.content).toContain(reportBody);
});

test.each([
  { maxTokens: 32_000, complete: false },
  { maxTokens: 100_000, complete: true },
])("a bound Worker report keeps observations separate from its assessment at $maxTokens tokens", async ({ maxTokens, complete }) => {
  const f = await dependencyResultCompactionFixture({ retainWorkerReportBinding: true });
  expect(f.selected.workerReportBinding).toBeDefined();
  expect(f.selected.summary).toContain(DEPENDENCY_BODY_MARKER);
  await f.commit({authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: f.call.callId,
    outcome: "completed", summary: "A fresh independently authored report."});
  const followUp = f.ledger.current().state.results.at(-1)!;
  await f.commit({authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "reviewer",
    objective: f.prompt, dependencyResultRefs: [f.selected.resultRef, followUp.resultRef]});
  const call = f.ledger.current().state.calls.at(-1)!;
  const snapshot = projectReviewerReviewSnapshot({requestId: f.requestId, requestObjective: f.prompt, ledger: f.ledger, call,
    contextCompactionStore: f.store, contentBudget: {maxTokens}, trace: false});
  const context = projectReviewerModelContext(snapshot, call);
  const wire = [...context.referenceMessages.map(message => message.content), context.prompt].join("\n");
  expect(wire.split("The assigned source was observed.").length - 1).toBe(1);
  expect(wire.split("A fresh independently authored report.").length - 1).toBe(1);
  expect(wire).not.toContain("runtime_worker_execution_report_v1");
  expect(wire).not.toContain(UNSELECTED_RESULT_MARKER);
  const selectedFact = snapshot.facts.find(fact => fact.factRef === f.selected.resultRef)!;
  expect(selectedFact.summary).not.toContain(DEPENDENCY_BODY_MARKER);
  expect(selectedFact.summaryContinuation).toBeUndefined();
  expect(wire.split(DEPENDENCY_BODY_MARKER)).toHaveLength(2);
  expect(wire.split("SOURCE_END")).toHaveLength(2);
  expect(wire.includes("[runtime projection omitted")).toBe(!complete);
  expect(snapshot.projectionComplete).toBe(complete);
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).toContain('"pass"');
});

test("a scoped result can use only a matching inherited-report digest from a selected sibling", async () => {
  const f = await plannerDependencyFixture({sharedInherited: true});
  const inherited = f.inherited!;
  const root = f.selected.find(result =>
    result.workerReportBinding?.dependencies.some(row => row.resultRef === inherited.resultRef))!;
  const close = () => commitDependencyCommand(f.ledger, {authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: f.ledger.current().state.activeCallId, outcome: "completed", summary: "Checked the inherited report."});
  await close();
  await commitDependencyCommand(f.ledger, {authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "worker", objective: "Review this selected result.", dependencyResultRefs: [root.resultRef]});
  await close();
  const owner = f.ledger.current().state.results.at(-1)!;
  await commitDependencyCommand(f.ledger, {authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "reviewer", objective: f.request.prompt, dependencyResultRefs: [root.resultRef, owner.resultRef]});
  const head = f.ledger.current();
  const call = head.state.calls.at(-1)!;
  const store = createRequestContextCompactionStore();
  function record(producerResult: typeof root, prefix: string, digest: string) {
    const producer = head.state.calls.find(row => row.callId === producerResult.producerCallId)!;
    const ref = prefix + inherited.resultRef;
    const source = projectSelectedDependencyResultSources(head, producer).find(candidate => candidate.sourceRef === ref)!;
    store.registerSources([source]);
    store.commit({kind: "runtime_semantic_compaction_checkpoint_v2", requestId: f.request.requestId,
      currentRequestFingerprint: hash(f.request.prompt), roleId: "worker", callId: producer.callId,
      objectiveFingerprint: hash(producer.objective!), contextLane: "role_continuation",
      scopeId: "worker:" + producer.callId + ":request-tool-results", sourceRevision: producerResult.receipt!.sourceRevision,
      allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
      sourceDigests: [{sourceRef: ref, sourceFingerprint: source.sourceFingerprint, digest}],
      continuation: createSuperContinuation("Preserve the scoped report.")});
  }
  function project(current = store) {
    const snapshot = projectReviewerReviewSnapshot({requestId: f.request.requestId, requestObjective: f.request.prompt,
      ledger: f.ledger, call, contentBudget: {maxTokens: 32_000}, contextCompactionStore: current, trace: false});
    const context = projectReviewerModelContext(snapshot, call);
    return [...context.referenceMessages.map(message => message.content), context.prompt].join("\n");
  }
  record(root, "dependency-result:", "INELIGIBLE_DIRECT_RESULT_DIGEST");
  expect(project()).not.toContain("INELIGIBLE_DIRECT_RESULT_DIGEST");
  record(owner, "inherited-dependency-result:", "ELIGIBLE_NARROW_REPORT_DIGEST");
  const wire = project();
  expect(wire).not.toContain("INELIGIBLE_DIRECT_RESULT_DIGEST");
  expect(wire.split("ELIGIBLE_NARROW_REPORT_DIGEST").length - 1).toBe(1);
  expect(wire).not.toContain("An earlier read observed this condition.");
  expect(() => project({...store, materializeSource: () => undefined})).toThrow("context_compaction_source_materialization_missing");
});
