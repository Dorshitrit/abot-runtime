import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { projectReviewerFinalEvidence, type ReviewerEvidenceCandidate } from "../steps/reviewer-decision/final-evidence.js";
import { createReviewerDecisionFormat } from "../steps/reviewer-decision/format.js";
import { normalizeReviewerReviewSnapshot } from "../steps/reviewer-decision/input.js";
import { projectReviewerModelContext } from "../steps/reviewer-decision/model-context.js";
import { projectReviewerReviewSnapshot } from "../steps/reviewer-decision/projection.js";
import { buildReviewerDecisionInstructions } from "../steps/reviewer-decision/prompt.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

async function reviewParallelResults(readFirst: boolean, verifyLater = false) {
  const requestId = "review-parallel-results";
  const objective = "Update both targets.";
  const policy = createRequestRoleCallPolicy(resolveRequestExecutionPolicy("supervisor-worker-v1"));
  const ledger = createRoleCallLedger({ requestId, policy });
  const apply = (command: unknown) => commitDependencyCommand(ledger, command);
  await apply({ authority: "runtime", type: "create_root" });
  await apply({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", objective });
  const callId = ledger.current().state.activeCallId!;
  const operations = ["mutation", "observation"];
  if (readFirst) operations.reverse();
  const head = await apply({
    authority: "active_role", type: "begin_capability_batch", callId, invocationAttempt: 1,
    entries: operations.map((declaredEffect, index) => ({
      capabilityId: "fixture." + declaredEffect, declaredEffect, controlsJson: "{}",
      actionFingerprint: "sha256:" + String(index).repeat(64),
    })),
  });
  const settle = (executionId: string, toolName: string) => apply({
    authority: "runtime", type: "settle_capability_execution", callId, executionId,
    outcome: "succeeded",
    references: ["A", "B"].map(target => ({ kind: "tool_target", target })),
    exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "fixture." + toolName, content: executionId, progress: true, producedNewInformation: true },
    },
  });
  for (const execution of [...head.state.capabilityExecutions].reverse()) {
    await settle(execution.executionId, execution.declaredEffect!);
  }
  if (verifyLater) {
    const verification = await apply({
      authority: "active_role", type: "begin_capability_execution", callId, invocationAttempt: 2,
      capabilityId: "fixture.observation", declaredEffect: "observation", controlsJson: "{}",
    });
    await settle(verification.state.capabilityExecutions.at(-1)!.executionId, "observation");
  }
  const result = (await apply({
    authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: callId,
    outcome: "completed", summary: "Both operations completed.",
  })).state.results.at(-1)!;
  const call = (await apply({
    authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "reviewer",
    objective, dependencyResultRefs: [result.resultRef],
  })).state.calls.at(-1)!;
  const snapshot = normalizeReviewerReviewSnapshot(projectReviewerReviewSnapshot({
    requestId, requestObjective: objective, ledger, call, contentBudget: { maxTokens: 4_000 }, trace: false,
  }), call);
  expect(snapshot.projectionComplete).toBe(true);
  expect(snapshot.evidence.map(row => row.evidenceRef)).toEqual(
    ledger.current().state.capabilityExecutions.map(row => row.executionId),
  );
  const { prompt } = projectReviewerModelContext(snapshot, call);
  const audit = JSON.parse(prompt);
  expect(audit).not.toHaveProperty("verificationCoverage");
  for (const entry of audit.effects) expect(entry).not.toHaveProperty("effect");
  return { snapshot, call, effects: audit.effects };
}

test.each([true, false])("parallel peers are visible as one attempt (read first: %s)", async readFirst => {
  const { snapshot, effects } = await reviewParallelResults(readFirst);
  const attempt = { callId: "call-2", invocationAttempt: 1 };
  expect(effects).toMatchObject([{ attempt }, { attempt }]);
  expect(buildReviewerDecisionInstructions()).toContain("A parallel read cannot verify a write");
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).toContain('"pass"');
});

test("a later verification has its own attempt", async () => {
  const { snapshot, effects } = await reviewParallelResults(false, true);
  expect(effects).toMatchObject([
    { attempt: { callId: "call-2", invocationAttempt: 1 } },
    { attempt: { callId: "call-2", invocationAttempt: 1 } },
    { attempt: { callId: "call-2", invocationAttempt: 2 } },
  ]);
  expect(JSON.stringify(createReviewerDecisionFormat(snapshot).schema)).toContain('"pass"');
});

test("the same attempt number in a later worker is independent", async () => {
  const { snapshot, call } = await reviewParallelResults(false);
  const later = { ...snapshot.evidence[1]!, evidenceRef: "later", attempt: { callId: "call-20", invocationAttempt: 1 } };
  const { prompt } = projectReviewerModelContext({ ...snapshot, evidence: [...snapshot.evidence, later] }, call);
  expect(JSON.parse(prompt).effects).toMatchObject([
    { attempt: { callId: "call-2", invocationAttempt: 1 } },
    { attempt: { callId: "call-2", invocationAttempt: 1 } },
    { attempt: { callId: "call-20", invocationAttempt: 1 } },
  ]);
});

test("a satisfied fact stays bound to its exact receipt", async () => {
  const { snapshot, call } = await reviewParallelResults(false);
  const write = snapshot.evidence[0]!;
  const newerWrite = {
    ...write, evidenceRef: "newer", attempt: { callId: "call-2", invocationAttempt: 2 },
    references: write.references!.filter(({ target }) => target === "A"),
  };
  const { prompt } = projectReviewerModelContext({
    ...snapshot, evidence: [write, newerWrite],
    facts: [{
      factRef: "verified", kind: "artifact_verification", status: "satisfied",
      subjectRefs: write.subjectRefs, evidenceRefs: [write.evidenceRef], summary: "First change verified.",
    }],
  }, call);
  expect(JSON.parse(prompt)).toMatchObject({
    claims: [{ status: "satisfied", evidenceRefs: [write.evidenceRef] }],
    effects: [{ evidenceRef: write.evidenceRef }, { evidenceRef: "newer" }],
  });
});

test("parallel changes retain both receipts and cannot supersede one another", () => {
  const write = (executionId: string, invocationAttempt: number): ReviewerEvidenceCandidate => ({
    executionId, attempt: { callId: "call-2", invocationAttempt },
    outcome: "succeeded", summary: executionId, subjectRef: "call:call-2",
    references: [{ kind: "tool_target", target: "A" }],
  });
  const projection = projectReviewerFinalEvidence(
    [write("old", 1), write("first", 2), write("second", 2)], { maxTokens: 4_000 },
  );
  expect(projection.evidence.map(row => row.evidenceRef)).toEqual(["old", "first", "second"]);
});
