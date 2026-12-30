import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelGatewayClient } from "../ports.js";
import type { RequestCapabilityExecutionView } from "../request/execution-scope.js";
import type { WorkerCapabilityAdapter, WorkerCapabilityDescriptor } from "../orchestration/worker-capabilities/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { createRequestSteeringInbox, REQUEST_STEERING_MESSAGE_KIND } from "../request/request-steering.js";
import { createTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { runnerConfig, modelPolicy } from "./support/supervisor-runner-model-phases.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

function capsules(input: Parameters<ModelGatewayClient["invoke"]>[0], kind: string): Record<string, unknown>[] {
  return (input.messages as ChatMessage[]).flatMap(({ content }) => {
    try { const value = JSON.parse(content); return value?.kind === kind ? [value] : []; }
    catch { return []; }
  });
}

function reply(decision: unknown) { return { text: JSON.stringify({ decision }), meta: {} }; }

function capabilityDescriptor(capabilityId: string, group: "read" | "write"): WorkerCapabilityDescriptor {
  return {
    capabilityId, summary: `${group} one bounded artifact.`, catalogGroups: [group],
    effect: group === "read" ? "observation" : "mutation",
    controls: { type: "object", properties: {}, required: [], additionalProperties: false },
    controlsRefinement: "mechanical_when_complete",
  };
}

test("latest steering supersedes a resumed Supervisor plan and only its fresh Worker receives the new tool allocation", async () => {
  const steering = createRequestSteeringInbox({ requestId: "steering-reallocation" });
  const executeRead = vi.fn<WorkerCapabilityAdapter<RequestCapabilityExecutionView>["execute"]>(async () => ({
    outcome: "succeeded", summary: "Read the original artifact.",
    exactResult: { kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed", ok: true, payload: { source: "original" } },
  }));
  const executeWrite = vi.fn<WorkerCapabilityAdapter<RequestCapabilityExecutionView>["execute"]>(async () => ({
    outcome: "succeeded", summary: "Created the newest artifact.",
    exactResult: { kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed", ok: true, payload: { artifact: "newest" } },
  }));
  const adapters: readonly WorkerCapabilityAdapter<RequestCapabilityExecutionView>[] = [
    { descriptor: capabilityDescriptor("fixture.read", "read"), execute: executeRead },
    { descriptor: capabilityDescriptor("fixture.write", "write"), execute: executeWrite },
  ];
  let rootDecisions = 0;
  let workerDecisions = 0;
  const workerCallIds: unknown[] = [];
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async (input) => {
    if (input.modelStep === "supervisor.decision") {
      rootDecisions += 1;
      if (rootDecisions === 1) return reply({
        action: "create_plan",
        plan: { summary: "Initial work.", items: [{ workerCapabilityScope: { catalogGroupIds: ["read"] }, title: "Original", objective: "Inspect the original artifact." }] },
      });
      const updates = capsules(input, REQUEST_STEERING_MESSAGE_KIND);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        authority: "user", version: rootDecisions === 2 ? 1 : 2,
        updates: rootDecisions === 2
          ? [{ sequence: 1, text: "Replace the read task with writing." }]
          : [{ sequence: 1, text: "Replace the read task with writing." }, { sequence: 2, text: "Create only the newest artifact." }],
      });
      if (rootDecisions === 2) {
        steering.append({ steerId: "newer", text: "Create only the newest artifact." });
        return reply({
          action: "create_plan",
          plan: { summary: "Replacement work.", items: [{ workerCapabilityScope: { catalogGroupIds: ["read"] }, title: "Superseded", objective: "STALE_PLAN_TARGET" }] },
        });
      }
      if (rootDecisions === 3) return reply({
        action: "create_plan",
        plan: { summary: "Replacement work.", items: [{ workerCapabilityScope: { catalogGroupIds: ["write"] }, title: "Newest", objective: "Create only the newest artifact." }] },
      });
      expect(capsules(input, "runtime_child_result").map((value) => value.outcome)).toEqual(["yielded", "completed"]);
      const child = capsules(input, "runtime_child_result").at(-1)!;
      const report = JSON.parse(child.summary as string);
      expect(report).toMatchObject({ kind: "runtime_worker_execution_report_v1", callId: "call-3",
        executionOutcomes: [{ capabilityId: "fixture.write", outcome: "succeeded" }] });
      expect(child.evidence).toMatchObject({ requestToolResults: { results: [
        expect.objectContaining({ adapterResult: expect.objectContaining({ payload: { artifact: "newest" } }) }),
      ] } });
      expect(JSON.stringify(input.messages)).not.toContain("STALE_PLAN_TARGET");
      return reply({ action: "respond" });
    }
    if (input.modelStep === "worker.decision") {
      if (executeWrite.mock.calls.length > 0) return workerFusedReply(input, { action: "return_result" });
      workerDecisions += 1;
      expect(capsules(input, REQUEST_STEERING_MESSAGE_KIND)).toHaveLength(0);
      const assignment = capsules(input, "runtime_worker_assignment")[0]!;
      workerCallIds.push(assignment.callId);
      const encoded = JSON.stringify(assignment);
      expect(encoded).not.toContain("STALE_PLAN_TARGET");
      if (workerDecisions === 1) {
        expect(encoded).toContain("fixture.read");
        expect(encoded).not.toContain("fixture.write");
        steering.append({ steerId: "replace", text: "Replace the read task with writing." });
        return workerFusedReply(input, { action: "invoke_capability", capabilityId: "fixture.read", intent: "Read the old artifact." });
      }
      expect(encoded).toContain("fixture.write");
      expect(encoded).not.toContain("fixture.read");
      return workerFusedReply(input, { action: "invoke_capability", capabilityId: "fixture.write", intent: "Create the newest artifact." });
    }
    if (input.modelStep === "supervisor.response") return { text: "The newest artifact was created.", meta: {} };
    throw new Error(`Unexpected model step ${input.modelStep}`);
  });
  const request = createTestRequestExecutionScope({
    requestId: "steering-reallocation", sessionId: "steering-reallocation-session",
    prompt: "Complete the original artifact task.", historyMessages: [], shouldGenerateSessionTitle: false,
    runnerConfig, modelPolicy, agentMode: "reasoning", toolPermissionMode: "full_access",
    abortSignal: new AbortController().signal, requestSteering: steering,
    onAcknowledgement: vi.fn(), onSessionTitle: vi.fn(async () => undefined), onThinkingDelta: vi.fn(),
    onThinkingTrace: vi.fn(), onAnswerToken: vi.fn(), onEvent: vi.fn(),
    workerCapabilityProvider: { getDescriptors: () => adapters.map(({ descriptor }) => descriptor), getAdapters: () => adapters },
    modelGatewayClient: { invoke: withSupervisorPreparation(invoke), invokeRaw: vi.fn() },
  });
  await expect(runRequestRunner(request)).resolves.toEqual({
    output: "The newest artifact was created.", executionReceipt: expect.any(Object),
    finalObservation: { observationContent: expect.any(String) },
  });
  const updates = vi.mocked(request.onEvent).mock.calls.filter(([name]) => name === "planner.plan.updated");
  expect(updates.at(-1)?.[1]).toMatchObject({
    plan: { summary: "Replacement work.", total: 2, completed: 1, items: [
      { id: "plan-call-1-item-1", title: "Original", status: "pending" },
      { id: "plan-call-1-item-2", title: "Newest", status: "done" },
    ] },
  });
  expect(rootDecisions).toBe(4);
  expect(workerDecisions).toBe(2);
  expect(invoke.mock.calls.some(([input]) => input.modelStep === "worker.result")).toBe(false);
  expect(workerCallIds).toEqual(["call-2", "call-3"]);
  expect(executeRead).not.toHaveBeenCalled();
  expect(executeWrite).toHaveBeenCalledTimes(1);
  expect(executeWrite.mock.calls[0]![0].call).toMatchObject({
    callId: "call-3", parentCallId: "call-1", workerSteeringVersion: 2,
    workerCapabilityScope: { catalogGroupIds: ["write"] }, objective: "Create only the newest artifact.",
  });
});
