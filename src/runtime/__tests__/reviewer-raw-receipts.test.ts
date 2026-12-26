import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { createReviewerDecisionFormat } from "../steps/reviewer-decision/format.js";
import { assessReviewerDecisionInputBudget, resolveReviewerDecisionContextBudget } from "../steps/reviewer-decision/input.js";
import { projectReviewerReviewSnapshot } from "../steps/reviewer-decision/projection.js";
import { semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("large results without summaries leave a usable review when only previews fit", async () => {
  const { request } = semanticContractFixture({ contextWindowTokens: 12_288, policy: "supervisor-worker-v1" }).params;
  const { requestId, prompt } = request;
  const policy = createRequestRoleCallPolicy(resolveRequestExecutionPolicy("supervisor-worker-v1"));
  const ledger = createRoleCallLedger({ requestId, policy });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  await commit({ authority: "runtime", type: "create_root" });
  const worker = (await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "worker", objective: prompt })).state.calls.at(-1)!;
  const callId = worker.callId;
  const contents = Array.from({ length: 7 }, (_, i) => `result-${i} ` + "x".repeat(33_000) + ` end-${i}`);
  for (const content of contents) {
    const execution = (await commit({ authority: "active_role", type: "begin_capability_execution", callId,
      invocationAttempt: ledger.current().state.calls.at(-1)!.activationCount, capabilityId: "record", declaredEffect: "observation",
      intent: prompt, controlsJson: "{}" })).state.capabilityExecutions.at(-1)!;
    await commit({ authority: "runtime", type: "settle_capability_execution", callId,
      executionId: execution.executionId, outcome: "succeeded", exactResult: {
        kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: { ok: true, tool: "record", content, producedNewInformation: true },
      } });
  }
  const result = (await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: callId, outcome: "completed", summary: "Records inspected." })).state.results.at(-1)!;
  const call = (await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "reviewer", objective: prompt, dependencyResultRefs: [result.resultRef] })).state.calls.at(-1)!;
  const project = (maxTokens: number) => projectReviewerReviewSnapshot({
    requestId, requestObjective: prompt, ledger, call, contentBudget: { maxTokens }, trace: false,
  });
  const preview = project(0);
  const budget = resolveReviewerDecisionContextBudget(request);
  const { fits, budget: measured } = assessReviewerDecisionInputBudget(request, { call, snapshot: preview, budget });
  expect(fits, `${measured.estimatedInputTokens} tokens for ${measured.availableInputTokens} available`).toBe(true);
  expect(preview.evidence).toHaveLength(contents.length);
  expect(preview.projectionComplete).toBe(false);
  expect(JSON.stringify(createReviewerDecisionFormat(preview).schema)).toContain('"pass"');
  const full = project(200_000);
  expect(full.projectionComplete).toBe(true);
  expect(full.evidence.map(item => item.summary + JSON.parse(item.content!).summary.continuation)).toEqual(contents);
});
