import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { projectCanonicalRequestToolResult, projectToolResultReceipt } from "../context/canonical-capability-result.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { isRecord } from "../validation/strict-record.js";
import type { ModelGatewayClient } from "../ports.js";
import { createTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { stagedSuperFixture } from "./support/super-staged-compaction-fixture.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const content = "One matching observation. ".repeat(22).trimEnd();
const comparison = "Compared the additional source. ".repeat(16).trimEnd();
const reason = "The second source was unavailable.";
const answer = "The available sources were compared.";
const decision = (value: unknown) => ({ text: JSON.stringify({ decision: value }), meta: {} });

async function handoff(summary?: string, planned = false) {
  const { request: base, invoke } = stagedSuperFixture(planned);
  const { executionPolicy: policy } = base;
  const projectCallIdentity = vi.fn(policy.rootContract.projectCallIdentity);
  let workers = 0;
  const workerCapabilityScope = { catalogGroupIds: ["read"] };
  const items = [
    { title: "Inspect", objective: "Check both sources.", workerCapabilityScope },
    { title: "Compare", objective: "Compare the existing observation with another source.", workerCapabilityScope },
  ];
  const execute = vi.fn(async () => ({
    outcome: "succeeded" as const,
    exactResult: {
      kind: "registered_tool_execution_result_v1" as const, authority: "registered_plugin" as const, status: "executed" as const,
      result: { tool: "fixture_search", ok: true, producedNewInformation: true,
        content: workers === 1 ? content : comparison, ...(summary && workers === 1 ? { summary } : {}) },
    },
  }));
  invoke.mockImplementation(withSupervisorPreparation(async input => {
    if (input.modelStep === "supervisor.decision") {
      if (workers === 4) return decision({ action: "respond" });
      if (planned) return decision({ action: "create_plan", plan: { summary: base.prompt, items } });
      return decision({ action: "invoke_role", roleId: "worker",
        objective: items[workers === 0 ? 0 : 1]!.objective, workerCapabilityScope });
    }
    if (input.modelStep === "worker.decision") {
      workers++;
      if (workers === 2) return workerFusedReply(input, { action: "return_failure", reason }, "One source was inspected.");
      if (workers === 4) return workerFusedReply(input, { action: "return_result" }, "Both available sources were compared.");
      return workerFusedReply(input, { action: "invoke_capability", capabilityId: STAGED_CAPABILITY.capabilityId,
        intent: "Inspect an assigned source.", operationObjective: "Collect the next observation." });
    }
    if (input.modelStep === "capability.controls")
      return decision({ action: "invoke_capability", controls: { query: workers === 1 ? "first" : "other" } });
    if (input.modelStep === "supervisor.response") return { text: answer, meta: {} };
    throw new Error("Unexpected model step " + input.modelStep);
  }));
  const request = createTestRequestExecutionScope({
    ...base,
    workerCapabilityProvider: {
      getDescriptors: () => [STAGED_CAPABILITY],
      getAdapters: () => [{ descriptor: STAGED_CAPABILITY, execute }],
    },
  }, { executionPolicy: { ...policy, rootContract: { ...policy.rootContract, projectCallIdentity } } });
  const result = await runRequestRunner(request);
  expect(result.output).toBe(answer);
  expect(execute).toHaveBeenCalledTimes(2);
  const head = projectCallIdentity.mock.calls.at(-1)![0];
  const [first, relay] = head.state.results;
  if (!first || !relay) throw new Error("Expected both Worker outcomes.");
  const execution = head.state.capabilityExecutions[0]!;
  const exact = projectCanonicalRequestToolResult(head, execution);
  const receipt = projectToolResultReceipt(exact, execution);
  const stored = record(JSON.parse(relay.summary));
  const dependency = uniqueRow(record(stored.evidence).dependencyResults, "resultRef", first.resultRef);
  expect(first).toMatchObject({ outcome: "failed", summary: reason });
  expect(relay.outcome).toBe("completed");
  expect(dependency.outcome).toBe("failed");
  expect(dependency.observations).toEqual([exact]);
  expect(exact).toMatchObject({ outcome: "succeeded", adapterResult: { result: { content } } });
  expect(receipt).toMatchObject({ outcome: "succeeded", summary: summary ?? content });
  const calls = invoke.mock.calls.map(([input]) => input);
  const counts = vi.mocked(base.modelGatewayClient.countInputTokens!).mock.calls.map(([input]) => input);
  const stage = (step: string, index: number) => {
    const input = calls.filter(candidate => candidate.modelStep === step).at(index);
    if (!input) throw new Error("Missing step " + step);
    expect(counts.some(count => count.modelStep === step && count.messages === input.messages)).toBe(true);
    return input;
  };
  if (planned) {
    expect(calls.filter(input => input.modelStep === "planner.decision")).toEqual([]);
    const input = stage("supervisor.decision", -1);
    const second = head.state.capabilityExecutions[1]!;
    const direct = projectCanonicalRequestToolResult(head, second);
    const results = packet(input, "runtime_request_tool_results_v1");
    const secondReceipt = uniqueRow(results.row.results, "executionId", second.executionId);
    expect(secondReceipt).toEqual(projectToolResultReceipt(direct, second));
    expect(secondReceipt.summary).toBe(comparison);
    const child = packet(input, "runtime_child_result", relay.resultRef);
    const tools = record(record(child.row.evidence).requestToolResults);
    const executionRow = uniqueRow(tools.results, "executionId", second.executionId);
    const adapter = record(executionRow.adapterResult);
    const { contentReference, ...rest } = record(adapter.result);
    expect(rest).not.toHaveProperty("content");
    expect(contentReference).toEqual({
      kind: "runtime_request_tool_results_v1", executionId: second.executionId, field: "results[].summary",
    });
    expect({ ...adapter, result: { ...rest, content: secondReceipt.summary } }).toEqual(direct.adapterResult);
    expect(JSON.stringify(input.messages).split(comparison)).toHaveLength(2);
    return { exact, receipt, first, relay, views: [{ input, receiptFirst: true }] };
  }
  // The first handoff has no second copy yet.
  const firstReturn = stage("supervisor.decision", -2);
  expect(packet(firstReturn, "runtime_child_result", first.resultRef).row).toMatchObject({ outcome: "failed", summary: reason });
  expect(packet(firstReturn, "runtime_request_tool_results_v1").row.results).toEqual([receipt]);
  return { exact, receipt, first, relay, views: [
    { input: stage("worker.decision", -2), receiptFirst: true },
    { input: stage("capability.controls", -1), receiptFirst: true },
    { input: stage("worker.decision", -1), receiptFirst: false },
    { input: stage("supervisor.decision", -1), receiptFirst: true },
    { input: stage("supervisor.response", -1), receiptFirst: true },
  ] };
}

function record(value: unknown) {
  if (!isRecord(value)) throw new Error("Missing evidence record.");
  return value;
}

function uniqueRow(value: unknown, field: string, id: string) {
  if (!Array.isArray(value)) throw new Error("Missing evidence rows.");
  const matches = value.filter(isRecord).filter(row => row[field] === id);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

type Input = Parameters<ModelGatewayClient["invoke"]>[0];

function packet(input: Input, kind: string, resultRef?: string) {
  if (!Array.isArray(input.messages)) throw new Error("Expected message array.");
  const matches = input.messages.flatMap((message: unknown, index) => {
    if (!isRecord(message) || message.role !== "user" || typeof message.content !== "string") return [];
    let row: unknown;
    try { row = JSON.parse(message.content); } catch { return []; }
    if (!isRecord(row) || row.kind !== kind || (resultRef && row.resultRef !== resultRef)) return [];
    return [{ row, index }];
  });
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

test.each([
  { planned: false, summary: undefined },
  { planned: false, summary: "Distinct preview of the successful observation." },
  { planned: true, summary: undefined },
])(
  "a failed Worker hands off a successful observation (planned=$planned, summary=$summary)", async ({ planned, summary }) => {
    const { exact, receipt, first, relay, views } = await handoff(summary, planned);
    const { executionId } = exact;
    for (const { input, receiptFirst } of views) {
      const childReturn = input.modelStep?.startsWith("supervisor.");
      const kind = childReturn ? "runtime_child_result" : "runtime_worker_assignment";
      const owner = packet(input, kind, childReturn ? relay.resultRef : undefined);
      const results = packet(input, "runtime_request_tool_results_v1");
      expect(results.index < owner.index).toBe(receiptFirst);
      const projected = uniqueRow(results.row.results, "executionId", executionId);
      expect(projected).toMatchObject({ callId: first.producerCallId, outcome: "succeeded" });
      if (childReturn) {
        const { presenceEffect, ...counts } = JSON.parse(relay.summary).ownExecution;
        expect(presenceEffect).toEqual(expect.any(String));
        expect(owner.row.childOwnExecution).toEqual({ ...counts, presenceEffect });
        expect(JSON.parse(String(owner.row.summary)).ownExecution).toEqual(counts);
      }
      const evidence = childReturn ? record(owner.row.evidence) : owner.row;
      const dependency = uniqueRow(evidence.dependencyResults, "resultRef", first.resultRef);
      expect(dependency).toMatchObject({ producerCallId: first.producerCallId, outcome: "failed" });
      const observation = uniqueRow(dependency.observations, "executionId", executionId);
      const adapter = record(observation.adapterResult);
      const result = record(adapter.result);
      if (summary) {
        expect(projected).toEqual(receipt);
        expect(observation).toEqual(exact);
        continue;
      }
      expect(JSON.stringify(input.messages).split(content), input.modelStep).toHaveLength(2);
      if (receiptFirst) {
        expect(observation).toEqual(exact);
        const { summaryReference, ...identity } = projected;
        expect(identity).not.toHaveProperty("summary");
        expect(summaryReference).toEqual({
          kind, ...(childReturn ? { ownerResultRef: relay.resultRef } : {}),
          resultRef: first.resultRef, executionId,
          field: (childReturn ? "evidence." : "") + "dependencyResults[].observations[].adapterResult.result.content",
        });
        expect({ ...identity, summary: result.content }).toEqual(receipt);
        continue;
      }
      expect(projected).toEqual(receipt);
      const { contentReference, ...rest } = result;
      expect(rest).not.toHaveProperty("content");
      expect(contentReference).toEqual({ kind: "runtime_request_tool_results_v1", executionId, field: "results[].summary" });
      const restored = { ...adapter, result: { ...rest, content: projected.summary } };
      expect({ ...observation, adapterResult: restored }).toEqual(exact);
    }
  },
);
