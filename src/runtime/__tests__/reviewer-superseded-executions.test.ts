import { afterEach, beforeEach, expect, test } from "vitest";
import { buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import { createRequestContextCompactionStore } from "../context/semantic-compaction/store.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { issueWorkerReportBinding } from "../orchestration/role-calls/worker-report-binding.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { REVIEWER_MAX_EVIDENCE } from "../steps/reviewer-decision/contracts.js";
import { estimateContentTokens, projectReviewerFinalEvidence, type ReviewerEvidenceCandidate } from "../steps/reviewer-decision/final-evidence.js";
import { createReviewerDecisionFormat } from "../steps/reviewer-decision/format.js";
import { projectReviewerModelContext } from "../steps/reviewer-decision/model-context.js";
import { projectReviewerReviewSnapshot } from "../steps/reviewer-decision/projection.js";
import { buildWorkerExecutionReport } from "../steps/worker-decision/execution-report.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

async function reviewSequentialWrites(details?: {
  summary: string; changeSummary?: string; assessment?: { content: string; summary?: string };
}) {
  const requestId = "reviewer-sequential-writes";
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
      callId: worker.callId, executionId, outcome: "succeeded",
      ...(change && details?.assessment),
      references: [{ kind: "tool_target", target: "shared-target" }],
      exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: { ok: true, tool: capabilityId, content, ...(change ? {
          ...(details && { summary: details.summary }),
          change: { content: change, ...(details?.changeSummary && { summary: details.changeSummary }) },
        } : {}),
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
  return { initial, previous, current, verification, call, project: (maxTokens: number) => projectReviewerReviewSnapshot({
    requestId, requestObjective: objective, ledger, call, contentBudget: { maxTokens },
    contextCompactionStore: createRequestContextCompactionStore(), trace: false,
  }) };
}

test("a bound report can pass with all original observations and writes", async () => {
  const f = await reviewSequentialWrites();
  const snapshot = f.project(50_000);
  const allRefs = [f.initial, f.previous, f.current, f.verification];
  expect(snapshot.evidence.map(row => row.evidenceRef)).toEqual(allRefs);
  expect(snapshot.evidence[0]).toMatchObject({ summary: "Original contents" });
  expect(snapshot.evidence[1]).toMatchObject({ summary: "Obsolete intermediate write" });
  expect(snapshot.evidence[2]).toMatchObject({
    summary: "Updated contents",
    content: "Retained details of the effective write",
  });
  expect(snapshot.evidence[3]).toMatchObject({ summary: "Verified final contents" });
  expect(snapshot.evidence[3]).not.toHaveProperty("content");
  const fact = snapshot.facts[0]!;
  const report = JSON.parse(fact.summary + (fact.summaryContinuation ?? ""));
  expect(report.kind).toBe("reviewer_worker_report");
  expect(report).not.toHaveProperty("supersededExecutions");
  expect(report.executionRefs).toEqual(allRefs);
  expect(report.assessment.evidenceRefs).toEqual([f.previous, f.verification]);
  expect(report).not.toHaveProperty("unavailableRefs");
  expect(JSON.stringify(report)).not.toContain("Obsolete intermediate write");
  expect(snapshot.projectionComplete).toBe(true);
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).toContain('"pass"');
});

test("a receipt over budget marks omissions and leaves the verdict to the Reviewer", async () => {
  const f = await reviewSequentialWrites();
  const snapshot = f.project(0);
  expect(snapshot.evidence.find(row => row.evidenceRef === f.current)?.content).toBeUndefined();
  expect(snapshot.projectionComplete).toBe(false);
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).toContain('"pass"');
});

test("the reviewer sees distinct producer and change texts even with a separate assessment", async () => {
  const f = await reviewSequentialWrites({
    summary: "Producer summary", changeSummary: "Change overview",
    assessment: { content: "Separate observation", summary: "Runtime summary" },
  });
  const snapshot = f.project(50_000);
  const item = snapshot.evidence.find(row => row.evidenceRef === f.current)!;
  expect(item.summary).toBe("Runtime summary");
  expect(JSON.parse(item.content!)).toEqual({
    content: "Updated contents", summary: "Producer summary",
    change: "Retained details of the effective write", changeSummary: "Change overview",
    assessment: "Separate observation",
  });
  const context = projectReviewerModelContext(snapshot, f.call);
  const wire = [...context.referenceMessages.map(message => message.content), context.prompt].join("\n");
  for (const text of [item.summary, ...Object.values<string>(JSON.parse(item.content!))]) {
    expect(wire.split(text)).toHaveLength(2);
  }
  expect(snapshot.projectionComplete).toBe(true);
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).toContain('"pass"');
  const limited = f.project(0);
  const fact = limited.facts[0]!;
  expect(JSON.parse(fact.summary + (fact.summaryContinuation ?? "")).unavailableContentRefs).toContain(f.current);
  expect(limited.projectionComplete).toBe(false);
  expect(JSON.stringify(createReviewerDecisionFormat(limited).schema)).toContain('"pass"');
});

test("a continued summary retains both the tool result and the change exactly once", async () => {
  const summary = "A".repeat(2_500);
  const f = await reviewSequentialWrites({ summary, changeSummary: summary });
  const snapshot = f.project(50_000);
  const item = snapshot.evidence.find(row => row.evidenceRef === f.current)!;
  const continued = JSON.parse(item.content!);
  expect(item.summary + continued.summary.continuation).toBe(summary);
  expect(JSON.parse(continued.originalContent)).toEqual({
    content: "Updated contents", change: "Retained details of the effective write",
  });
  expect(snapshot.projectionComplete).toBe(true);
});

test.each([false, true])("receipt completeness follows available tokens (verified digest: %s)", (verified) => {
  const content = "x".repeat(32_769);
  const candidates: ReviewerEvidenceCandidate[] = [{
    executionId: "oversize", outcome: "succeeded", summary: "Result", subjectRef: "call:worker", content,
    ...(verified ? { verifiedCompactedSource: true } : {}),
  }];
  const cost = estimateContentTokens(content);
  for (const maxTokens of [100_000, cost]) {
    const full = projectReviewerFinalEvidence(candidates, { maxTokens });
    expect(full.evidence[0]!.content).toBe(content);
    expect(full.omittedContentChars).toBe(0);
    expect(full.projectionComplete).toBe(true);
  }
  const result = projectReviewerFinalEvidence(candidates, { maxTokens: cost - 1 });
  if (verified) {
    expect(result.evidence[0]!.content).toBeUndefined();
  } else {
    expect(result.evidence[0]!.content).toContain("runtime projection omitted");
    expect(estimateContentTokens(result.evidence[0]!.content!)).toBeLessThan(cost);
  }
  expect(result.omittedContentChars).toBeGreaterThan(0);
  expect(result.projectionComplete).toBe(false);
});

test("a multi-target write stays distinct and the evidence limit marks omissions", () => {
  const write = (id: string, ...targets: string[]): ReviewerEvidenceCandidate => ({
    executionId: id, outcome: "succeeded", summary: id, subjectRef: "call:worker",
    references: targets.map(target => ({ kind: "tool_target", target })),
  });
  const writes = [write("old", "a", "b"), write("update-a", "a"), write("update-b", "b")];
  const budget = { maxTokens: 100_000 };
  const full = projectReviewerFinalEvidence(writes, budget);
  expect(full.projectionComplete).toBe(true);
  expect(full.evidence.map(row => row.evidenceRef)).toEqual(["old", "update-a", "update-b"]);

  const extra = Array.from({ length: REVIEWER_MAX_EVIDENCE - 1 }, (_, i) => write("untargeted-" + i));
  const limited = projectReviewerFinalEvidence([...writes, ...extra], budget);
  expect(limited.projectionComplete).toBe(false);
  expect(limited.evidence.some(row => row.evidenceRef === "old")).toBe(false);
  expect(limited.evidence.some(row => row.evidenceRef === "update-a")).toBe(false);
  expect(limited.evidence.some(row => row.evidenceRef === "update-b")).toBe(true);
});
