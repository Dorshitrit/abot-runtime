import { afterEach, beforeEach, expect, test } from "vitest";
import { buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import { createRequestContextCompactionStore } from "../context/semantic-compaction/store.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { issueWorkerReportBinding } from "../orchestration/role-calls/worker-report-binding.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { REVIEWER_MAX_EVIDENCE } from "../steps/reviewer-decision/contracts.js";
import { projectReviewerFinalEvidence, type ReviewerEvidenceCandidate } from "../steps/reviewer-decision/final-evidence.js";
import { createReviewerDecisionFormat } from "../steps/reviewer-decision/format.js";
import { projectReviewerReviewSnapshot } from "../steps/reviewer-decision/projection.js";
import { buildWorkerExecutionReport } from "../steps/worker-decision/execution-report.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

async function reviewSupersededWrites() {
  const requestId = "reviewer-superseded-writes";
  const objective = "Update and verify the assigned target.";
  const policy = createRequestRoleCallPolicy(resolveRequestExecutionPolicy("supervisor-worker-v1"));
  const ledger = createRoleCallLedger({ requestId, policy });
  await commitDependencyCommand(ledger, { authority: "runtime", type: "create_root" });
  await commitDependencyCommand(ledger, { authority: "active_role", type: "open_child",
    callerCallId: "call-1", roleId: "worker", objective });
  const activeWorker = () => ledger.current().state.calls.at(-1)!;

  async function execute(effect: "observation" | "mutation", content: string, change?: string) {
    const worker = activeWorker();
    const capabilityId = "test." + effect;
    const head = await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution",
      callId: worker.callId, invocationAttempt: worker.activationCount, capabilityId, declaredEffect: effect,
      intent: objective, controlsJson: "{}" });
    const executionId = head.state.capabilityExecutions.at(-1)!.executionId;
    await commitDependencyCommand(ledger, { authority: "runtime", type: "settle_capability_execution",
      callId: worker.callId, executionId, outcome: "succeeded", observedEffect: effect,
      references: [{ kind: "tool_target", target: "shared-target" }],
      exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: { ok: true, tool: capabilityId, content, ...(change ? { change: { content: change } } : {}),
          progress: true, producedNewInformation: true } } });
    return executionId;
  }

  const initial = await execute("observation", "Original contents");
  const previous = await execute("mutation", "Obsolete intermediate write");
  const current = await execute("mutation", "Updated contents", "Retained details of the effective write");
  const verification = await execute("observation", "Verified final contents");
  const worker = activeWorker();
  const view = projectRequestToolResults({ ledger, head: ledger.current(), modelStep: "worker.result", callId: worker.callId });
  const identity = { callId: worker.callId, parentCallId: worker.parentCallId!, invocationAttempt: worker.activationCount };
  const summary = buildWorkerExecutionReport({
    ...identity, depth: worker.depth, objective, dependencyResults: [], requestToolResults: view,
    requestToolResultsContextMessage: buildRequestToolResultsMessage(view),
  }, {
    binding: { ...identity, requestId, objectiveFingerprint: "objective", sourceRevision: view.sourceRevision,
      evidenceFingerprint: "evidence", evidenceRefs: [previous, verification] },
    decision: { requiresExecution: false, established: "Updated and verified.", remaining: "",
      evidenceRefs: [previous, verification] }, contextMessages: [],
  });
  const workerReportBinding = issueWorkerReportBinding(summary, requestId);
  expect(workerReportBinding).toBeDefined();
  const result = (await commitDependencyCommand(ledger, { authority: "runtime", type: "return_child",
    callerCallId: worker.parentCallId, childCallId: worker.callId, outcome: "completed",
    summary, workerReportBinding })).state.results.at(-1)!;
  const call = (await commitDependencyCommand(ledger, { authority: "active_role", type: "open_child",
    callerCallId: "call-1", roleId: "reviewer", objective, dependencyResultRefs: [result.resultRef] })).state.calls.at(-1)!;
  return { initial, previous, current, verification, project: (maxTokens: number) => projectReviewerReviewSnapshot({
    requestId, requestObjective: objective, ledger, call, contentBudget: { maxTokens },
    contextCompactionStore: createRequestContextCompactionStore(), trace: false,
  }) };
}

test("a bound report can pass after a write supersedes both an observation and an older write", async () => {
  const f = await reviewSupersededWrites();
  const snapshot = f.project(50_000);
  expect(snapshot.evidence.map(row => row.evidenceRef)).toEqual([f.current, f.verification]);
  expect(snapshot.evidence[0]).toMatchObject({
    summary: "Updated contents",
    content: "Retained details of the effective write",
  });
  expect(snapshot.evidence[1]).toMatchObject({ summary: "Verified final contents" });
  expect(snapshot.evidence[1]).not.toHaveProperty("content");
  const fact = snapshot.facts[0]!;
  const report = JSON.parse(fact.summary + (fact.summaryContinuation ?? ""));
  expect(report.kind).toBe("reviewer_worker_report");
  expect(report.supersededExecutions).toEqual({ [f.initial]: [f.current], [f.previous]: [f.current] });
  expect(new Set(report.executionRefs)).toEqual(new Set([f.current, f.verification]));
  expect(report.assessment.evidenceRefs).toEqual([f.previous, f.verification]);
  expect(report).not.toHaveProperty("unavailableRefs");
  expect(JSON.stringify(report)).not.toContain("Obsolete intermediate write");
  expect(snapshot.projectionComplete).toBe(true);
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).toContain('"pass"');
});

test("when the replacement's content exceeds the budget, a superseded report cannot grant pass", async () => {
  const f = await reviewSupersededWrites();
  const snapshot = f.project(0);
  expect(snapshot.evidence.find(row => row.evidenceRef === f.current)?.content).toBeUndefined();
  expect(snapshot.projectionComplete).toBe(false);
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).not.toContain('"pass"');
});

test("a multi-target write is superseded by both current writes even if one falls outside the evidence limit", () => {
  const write = (id: string, ...targets: string[]): ReviewerEvidenceCandidate => ({
    executionId: id, outcome: "succeeded", observedEffect: "mutation", summary: id, subjectRef: "call:worker",
    references: targets.map(target => ({ kind: "tool_target", target })),
  });
  const writes = [write("old", "a", "b"), write("update-a", "a"), write("update-b", "b")];
  const budget = { maxTokens: 100_000 };
  const full = projectReviewerFinalEvidence(writes, budget);
  expect(full.projectionComplete).toBe(true);
  expect(full.supersededExecutionRefs.get("old")).toEqual(["update-a", "update-b"]);
  expect(full.evidence.map(row => row.evidenceRef)).toEqual(["update-a", "update-b"]);

  const extra = Array.from({ length: REVIEWER_MAX_EVIDENCE - 1 }, (_, i) => write("untargeted-" + i));
  const limited = projectReviewerFinalEvidence([...writes, ...extra], budget);
  expect(limited.projectionComplete).toBe(false);
  expect(limited.supersededExecutionRefs).toEqual(full.supersededExecutionRefs);
  expect(limited.evidence.some(row => row.evidenceRef === "update-a")).toBe(false);
  expect(limited.evidence.some(row => row.evidenceRef === "update-b")).toBe(true);
});
