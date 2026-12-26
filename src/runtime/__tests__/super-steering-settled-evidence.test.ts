import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { REQUEST_TOOL_RESULTS_MESSAGE_KIND } from "../context/request-tool-results.js";
import { createRequestSteeringInbox, REQUEST_STEERING_MESSAGE_KIND } from "../request/request-steering.js";
import { runRequestRunner } from "../request/runner.js";
import { readInvalidOutputCapsules as capsules } from "./support/invalid-output-request.js";
import { createTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { createSupervisorMemoryFusionFixture } from "./support/supervisor-memory-fusion-fixture.js";
import { supervisorFormatName, withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { modelPolicy, runnerConfig } from "./support/supervisor-runner-model-phases.js";
import { STAGED_CAPABILITY as descriptor } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

type Input = Parameters<ModelGatewayClient["invoke"]>[0];
const reply = (decision: unknown) => ({ text: JSON.stringify({ decision }), meta: {} });
const reading = "sample_b847f613";
const query = "worker_only_query";
const metadata = "adapter_only_metadata";
const stale = "superseded_worker_assessment";
const objective = "Take one reading and explain the result.";
const update = "Give only the sample identifier from that reading. Do not repeat the operation.";

// The script can answer only from the evidence delivered to this invocation.
function observedSample(input: Input) {
  return JSON.stringify(input.messages).match(/sample_[a-f0-9]{8}/u)?.[0] ?? "missing";
}

test.each([
  { caller: "supervisor", memory: false },
  { caller: "supervisor", memory: true },
  { caller: "planner", memory: false },
])(
  "an interrupted Worker returns settled output to its $caller and the answer writer (memory=$memory)",
  async ({ caller, memory }) => {
    const requestId = "settled-steering-" + caller;
    const steering = createRequestSteeringInbox({ requestId });
    const execute = vi.fn(async () => ({
      outcome: "succeeded",
      exactResult: {
        kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: {
          ok: true, tool: "meter", content: "Reading complete. Output is in stdout.",
          stdout: reading, data: { internal: metadata },
        },
      },
    } as const));
    const workerCapabilityScope = { catalogGroupIds: ["read"] };
    const invoke = vi.fn<ModelGatewayClient["invoke"]>(async (input) => {
      const resumed = capsules(input, "runtime_child_result").length > 0;
      if (input.modelStep === "supervisor.decision") {
        if (resumed) return reply({ action: "respond", ...(memory ? { memoryCandidates: [] } : {}) });
        if (caller === "planner") return reply({ action: "invoke_role", roleId: "planner", objective });
        return reply({ action: "invoke_role", roleId: "worker", objective, workerCapabilityScope });
      }
      if (input.modelStep === "planner.decision") {
        if (resumed) return reply({ action: "return_result", result: observedSample(input) });
        return reply({
          action: "invoke_role", roleId: "worker",
          plan: { summary: objective, items: [{ title: "Read", objective, workerCapabilityScope }] },
        });
      }
      if (input.modelStep === "capability.controls") {
        return reply({ action: "invoke_capability", controls: { query } });
      }
      if (input.modelStep === "worker.decision") {
        if (!execute.mock.calls.length) return workerFusedReply(input, {
          action: "invoke_capability", capabilityId: descriptor.capabilityId, intent: "Take a reading.",
          operationObjective: "Obtain the requested sample identifier.",
        });
        // The result has already reached the Worker. Only its pending decision is stale.
        steering.append({ steerId: "format", text: update });
        return workerFusedReply(input, { action: "return_result" }, stale);
      }
      if (input.modelStep === "supervisor.response") return { text: observedSample(input), meta: {} };
      throw new Error("Unexpected model step " + input.modelStep);
    });
    const request = createTestRequestExecutionScope({
      requestId, sessionId: "settled-session", prompt: objective, historyMessages: [],
      ...(memory ? { longTermMemory: createSupervisorMemoryFusionFixture().memory } : {}),
      shouldGenerateSessionTitle: false, runnerConfig, modelPolicy, agentMode: "reasoning", toolPermissionMode: "full_plus",
      abortSignal: new AbortController().signal, requestSteering: steering,
      onAcknowledgement: vi.fn(), onSessionTitle: vi.fn(async () => undefined), onThinkingDelta: vi.fn(),
      onThinkingTrace: vi.fn(), onAnswerToken: vi.fn(), onEvent: vi.fn(),
      workerCapabilityProvider: { getDescriptors: () => [descriptor], getAdapters: () => [{ descriptor, execute }] },
      modelGatewayClient: { invoke: withSupervisorPreparation(invoke), invokeRaw: vi.fn() },
    });
    const result = await runRequestRunner(request);
    const inputs = invoke.mock.calls.map(([input]) => input);
    const workers = inputs.filter(input => input.modelStep === "worker.decision");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(2);
    expect(observedSample(workers[0]!)).toBe("missing");
    expect(observedSample(workers[1]!)).toBe(reading);
    expect(JSON.stringify(workers[1]!.messages)).toContain(query);
    expect(JSON.stringify(workers[1]!.messages)).toContain(metadata);
    const resumed = inputs.slice(inputs.indexOf(workers[1]!) + 1);
    const expectedSteps = ["supervisor.decision", "supervisor.response"];
    if (caller === "planner") expectedSteps.unshift("planner.decision");
    expect(resumed.map(input => input.modelStep)).toEqual(expectedSteps);
    if (memory) expect(supervisorFormatName(resumed[0]!)).toBe("supervisor_decision_with_memory_candidates");
    expect(capsules(resumed[0]!, "runtime_child_result")).toContainEqual(
      expect.objectContaining({ roleId: "worker", outcome: "yielded", steeringVersion: 1 }),
    );
    for (const input of resumed) {
      const receipts = capsules(input, REQUEST_TOOL_RESULTS_MESSAGE_KIND);
      // A Planner can relay its answer, but the root cannot open its grandchild's output.
      if (caller === "planner" && input.modelStep !== "planner.decision") {
        expect(JSON.stringify(receipts)).not.toContain(reading);
      } else {
        expect(receipts).toMatchObject([{ results: [{ stdout: reading, outcome: "succeeded" }] }]);
      }
      expect(capsules(input, REQUEST_STEERING_MESSAGE_KIND)).toMatchObject([
        { authority: "user", updates: [{ sequence: 1, text: update }] },
      ]);
      const visible = JSON.stringify(input.messages);
      expect(visible).not.toContain(stale);
      expect(visible).not.toContain(query);
      expect(visible).not.toContain(metadata);
    }
    expect(resumed.map(observedSample)).toEqual(resumed.map(() => reading));
    expect(result.output).toBe(reading);
  },
);
