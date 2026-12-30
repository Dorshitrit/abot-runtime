import { workerFusedReply } from "./support/worker-evidence-script.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { runRequestRunner } from "../request/runner.js";
import { renderDegradedFinalization } from "../steps/degraded-finalization/render.js";
import {
  readInvalidOutputCapsules,
  type InvalidOutputModelInput,
} from "./support/invalid-output-request.js";
import { createRootInvalidOutputRequest } from "./support/root-invalid-output-fixture.js";

type Entry = Readonly<{
  step: InvalidOutputModelInput["modelStep"];
  output: string | ((input: InvalidOutputModelInput) => string);
  incomplete?: boolean;
}>;
const decision = (value: unknown) => JSON.stringify({ decision: value });
const WORK_RESULT = "The requested distinction has been explained.";
const PHRASING = {
  failureNotice: "The model reached its output-token limit before finishing its decision or response.",
  nextStep: "Review the selected model and reasoning settings before continuing.",
};

function returnedChild(input: InvalidOutputModelInput) {
  return readInvalidOutputCapsules(input, "runtime_child_result").at(-1)!;
}

function createDelegatedWorkScript(phase: "decision" | "response"): Entry[] {
  const script: Entry[] = [
    {
      step: "supervisor.decision",
      output: decision({
        action: "create_plan",
        plan: {
          summary: "Produce the requested explanation.",
          items: [
            {
              title: "Explain distinction",
              objective: "Explain the supplied distinction.",
            },
          ],
        },
      }),
    },
    { step: "worker.decision", output: (input) => workerFusedReply(input, { action: "return_result" }).text },
    { step: "worker.result", output: WORK_RESULT },
  ];
  script.push({
    step: "supervisor.decision",
    output(input) {
      expect(returnedChild(input)).toMatchObject({
        callerCallId: "call-1",
        childCallId: "call-2",
        roleId: "worker",
        outcome: "completed",
        summary: WORK_RESULT,
        workReceipt: { kind: "work_result_v1", producerCallId: "call-2", callerCallId: "call-1" },
      });
      expect(JSON.stringify(input.format)).not.toContain('"reviewer"');
      return decision({ action: "respond" });
    },
    incomplete: phase === "decision",
  });
  return script;
}

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each(["decision", "response"] as const)(
  "retains canonical work when final root %s yields no usable answer",
  async phase => {
    const script = createDelegatedWorkScript(phase);
    if (phase === "response") {
      // A valid response proposal after the no-tool plan is reconsidered once.
      script.push(script.at(-1)!);
      script.push({
        step: "supervisor.response",
        output: "",
        incomplete: true,
      });
    }
    // Only the exhausted root step runs again. No previously completed child is reactivated.
    script.push(script.at(-1)!);
    let next = 0;
    const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
      const entry = script[next++];
      expect(entry, `unexpected model step: ${input.modelStep}`).toBeDefined();
      expect(input.modelStep).toBe(entry!.step);
      return {
        text:
          typeof entry!.output === "string"
            ? entry!.output
            : entry!.output(input),
        meta: entry!.incomplete ? { providerCompletionReason: "length" } : {},
      };
    }));
    const request = createRootInvalidOutputRequest(invoke);
    const result = await runRequestRunner(request);
    const expected = renderDegradedFinalization({
      phrasing: PHRASING,
      input: {
        problem: { stage: "provider_completion", code: "output_incomplete" },
        progress: {
          planSummary: "",
          completed: [
            { id: "plan-call-1-item-1", title: "Explain distinction" },
          ],
          unresolved: [],
        },
      },
    });
    expect(result.output).toBe(expected);
    expect(result.finalObservation).toBeUndefined();
    expect(result.memoryCandidates).toBeUndefined();
    expect(next).toBe(script.length);
    expect(invoke.mock.calls.some(([input]) => input.modelStep === "degraded.finalization")).toBe(false);
    expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(expected);
    expect(request.modelGatewayClient.invokeRaw).not.toHaveBeenCalled();
  },
);
