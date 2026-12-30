import { workerFusedReply } from "./support/worker-evidence-script.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelGatewayClient } from "../ports.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import {
  createInvalidOutputRequest,
  readInvalidOutputCapsules,
  type InvalidOutputModelInput,
} from "./support/invalid-output-request.js";

type ModelEntry = Readonly<{
  step: InvalidOutputModelInput["modelStep"];
  output: string | ((input: InvalidOutputModelInput) => string);
}>;

const WORKER_RESULT = "Observed source detail. ".repeat(450) + "SOURCE_END";
const SECOND_RESULT = "The complete supplied source was assessed.";
const PLANNER_OBJECTIVE = "Coordinate the source assessment and its report.";
const FINAL_OUTPUT = "The source assessment has returned.";
const decision = (value: unknown) => JSON.stringify({ decision: value });

function assertSourceDependency(input: InvalidOutputModelInput) {
  const assignment = readInvalidOutputCapsules(input, "runtime_worker_assignment").at(-1)!;
  const parentCallId = "call-1";
  const producerCallId = "call-2";
  expect(assignment).toMatchObject({ callId: "call-3", parentCallId });
  expect(assignment.dependencyResults).toMatchObject([{
    producerCallId,
    resultRef: "result-1",
    roleId: "worker",
    outcome: "completed",
    summary: WORKER_RESULT,
    receipt: { kind: "work_result_v1", producerCallId, callerCallId: parentCallId },
  }]);
}

function assertRootPlanResults(input: InvalidOutputModelInput) {
  const children = readInvalidOutputCapsules(input, "runtime_child_result");
  expect(children).toMatchObject([
    {
      childCallId: "call-2", callerCallId: "call-1", resultRef: "result-1", summary: WORKER_RESULT,
      workReceipt: { kind: "work_result_v1", producerCallId: "call-2", callerCallId: "call-1" },
    },
    {
      childCallId: "call-3", callerCallId: "call-1", resultRef: "result-2",
      outcome: "completed", dependencyResultRefs: ["result-1"],
    },
  ]);
  expect(JSON.parse(children[1]!.summary)).toMatchObject({
    kind: "runtime_worker_execution_report_v1", callId: "call-3", parentCallId: "call-1",
    assessment: { authority: "accepted_model_judgment", established: SECOND_RESULT },
  });
  expect(JSON.stringify(input.messages).split(WORKER_RESULT)).toHaveLength(2);
}

function createLongResultScript(): ModelEntry[] {
  const work: ModelEntry[] = [
    {
      step: "supervisor.decision",
      output: decision({
        action: "create_plan",
        plan: {
          summary: PLANNER_OBJECTIVE,
          items: [
            { title: "Source", objective: "Describe the supplied source." },
            { title: "Assessment", objective: "Assess the returned source detail." },
          ],
        },
      }),
    },
    { step: "worker.decision", output: (input) => workerFusedReply(input, { action: "return_result" }).text },
    {
      step: "worker.result",
      output(input) {
        const assignment = readInvalidOutputCapsules(input, "runtime_worker_result_assignment").at(-1)!;
        expect(assignment).toMatchObject({ callId: "call-2", parentCallId: "call-1" });
        expect(readInvalidOutputCapsules(input, "runtime_worker_assignment")).toMatchObject([
          { callId: assignment.callId, objective: "Describe the supplied source." },
        ]);
        expect(assignment).not.toHaveProperty("objective");
        expect(assignment).not.toHaveProperty("dependencyResults");
        return WORKER_RESULT;
      },
    },
    {
      step: "worker.decision",
      output(input) {
        assertSourceDependency(input);
        return workerFusedReply(input, { action: "return_result" }, SECOND_RESULT).text;
      },
    },
  ];
  const route: ModelEntry = {
    step: "supervisor.decision",
    output(input) {
      assertRootPlanResults(input);
      return decision({ action: "respond" });
    },
  };
  return [...work, route, route, {
    step: "supervisor.response",
    output(input) {
      assertRootPlanResults(input);
      return FINAL_OUTPUT;
    },
  }];
}

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test(
  "preserves long prose through Worker authoring, sibling report and Supervisor response",
  async () => {
    expect(WORKER_RESULT.length).toBeGreaterThan(8_192);
    const script = createLongResultScript();
    let next = 0;
    const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
      const entry = script[next++];
      expect(entry, `unexpected model step: ${input.modelStep}`).toBeDefined();
      expect(input.modelStep).toBe(entry!.step);
      return {
        text: typeof entry!.output === "string" ? entry!.output : entry!.output(input),
        meta: {},
      };
    }));
    const request = createInvalidOutputRequest(invoke);
    await expect(runRequestRunner(request)).resolves.toEqual({ output: FINAL_OUTPUT });
    expect(next).toBe(script.length);
    expect(invoke.mock.calls.filter(([input]) => input.modelStep === "worker.result"))
      .toHaveLength(1);
    expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(FINAL_OUTPUT);
    expect(request.modelGatewayClient!.invokeRaw).not.toHaveBeenCalled();
  },
);
