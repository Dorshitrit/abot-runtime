import { workerFusedReply } from "./support/worker-evidence-script.js";
import { rootWorkCalls } from "./support/root-invalid-output-fixture.js";
import { supervisorFormatName, withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelGatewayClient } from "../ports.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import {
  createInvalidOutputRequest,
  readInvalidOutputCapsules,
  type InvalidOutputModelInput,
} from "./support/invalid-output-request.js";

type FailureStep =
  | "worker.decision"
  | "worker.result"
  | "none";
type ScriptEntry = Readonly<{
  step: InvalidOutputModelInput["modelStep"];
  output: string | ((input: InvalidOutputModelInput) => string);
  providerCompletionReason?: "length";
  timeout?: boolean;
  providerFailure?: boolean;
}>;

const REJECTED_OUTPUT = "INVALID_MODEL_OUTPUT_SENTINEL";
const FINAL_OUTPUT =
  "The bounded work is reported with its validation outcome.";
const RESULT = "The requested bounded report is ready.";
const PLANNER_OBJECTIVE = "Coordinate the requested bounded report.";
const WORKER_OBJECTIVE = "Produce the requested bounded report.";
const decision = (value: unknown) => JSON.stringify({ decision: value });

function invalidAttempts(
  step: FailureStep,
  providerCompletionReason?: "length",
  timeout = false,
  providerFailure = false,
): ScriptEntry[] {
  if (step === "none") return [];
  if (providerFailure)
    return [{ step, output: REJECTED_OUTPUT, providerFailure }];
  if (timeout) return [{ step, output: REJECTED_OUTPUT, timeout }];
  if (providerCompletionReason) {
    const cutoff = { step, output: REJECTED_OUTPUT, providerCompletionReason };
    return [cutoff, cutoff];
  }
  return Array.from({ length: step === "worker.result" ? 2 : 3 }, () => ({
    step,
    output: step === "worker.result" ? "" : REJECTED_OUTPUT,
  }));
}

function readReturnedChild(input: InvalidOutputModelInput) {
  const results = readInvalidOutputCapsules(input, "runtime_child_result");
  expect(results.length).toBeGreaterThan(0);
  expect(JSON.stringify(results)).not.toContain(REJECTED_OUTPUT);
  return results.at(-1)!;
}

function workerOutputFailed(step: FailureStep): boolean {
  if (step === "worker.decision") return true;
  return step === "worker.result";
}

function createScript(
  failureStep: FailureStep,
  providerCompletionReason?: "length",
  timeout = false,
  providerFailure = false,
): ScriptEntry[] {
  const workerFailed = workerOutputFailed(failureStep);
  const script: ScriptEntry[] = [
    {
      step: "supervisor.decision",
      output: decision({
        action: "create_plan",
        plan: {
          summary: PLANNER_OBJECTIVE,
          items: [{ title: "Produce report", objective: WORKER_OBJECTIVE }],
        },
      }),
    },
  ];
  if (failureStep === "worker.decision") {
    script.push(
      ...invalidAttempts(
        failureStep,
        providerCompletionReason,
        timeout,
        providerFailure,
      ),
    );
  } else {
    script.push(
      { step: "worker.decision", output: (input) => workerFusedReply(input, { action: "return_result" }, RESULT).text },
      ...(failureStep === "worker.result"
        ? invalidAttempts(
            failureStep,
            providerCompletionReason,
            timeout,
            providerFailure,
          )
        : [{ step: "worker.result" as const, output: RESULT }]),
    );
  }
  const callerCallId = "call-1";
  const childCallId = "call-2";
  const afterWorker: ScriptEntry = {
    step: "supervisor.decision",
    output(input) {
      const returned = readReturnedChild(input);
      expect(returned).toMatchObject({
        callerCallId,
        childCallId,
        roleId: "worker",
        outcome: workerFailed ? "failed" : "completed",
        workReceipt: { kind: "work_result_v1", callerCallId },
      });
      if (providerCompletionReason && workerFailed) {
        expect(returned.outputLimitExplanation).toMatch(/output tokens.*finish/i);
        expect(JSON.parse(returned.summary)).toMatchObject({
          reason: "output_incomplete",
          modelStep: failureStep,
          validationStage: "provider_completion",
          callId: childCallId,
          parentCallId: callerCallId,
        });
      } else expect(returned).not.toHaveProperty("outputLimitExplanation");
      if (timeout && workerFailed) {
        expect(JSON.parse(returned.summary)).toMatchObject({
          reason: failureStep.replace(".", "_") + "_timeout",
          modelStep: failureStep,
          validationStage: "model_step_timeout",
        });
      }
      if (providerFailure && workerFailed) {
        expect(JSON.parse(returned.summary)).toMatchObject({
          reason: "model_provider_failure",
          modelStep: failureStep,
          validationStage: "model_provider_stream",
          callId: childCallId,
          parentCallId: callerCallId,
        });
      }
      return decision({ action: "respond" });
    },
  };
  // Both the first decision and the no-tool recheck see the same handoff.
  script.push(afterWorker, afterWorker, {
    step: "supervisor.response",
    output(input) {
      expect(readReturnedChild(input)).toMatchObject({
        callerCallId, childCallId, roleId: "worker", outcome: workerFailed ? "failed" : "completed",
      });
      return FINAL_OUTPUT;
    },
  });
  return script;
}

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

describe("invalid output across delegated work", () => {
  const cases: {
    failureStep: FailureStep;
    providerCompletionReason?: "length";
    timeout?: boolean;
    providerFailure?: boolean;
  }[] = [
    { failureStep: "worker.decision" },
    { failureStep: "worker.result" },
    { failureStep: "none" },
    { failureStep: "worker.decision", providerCompletionReason: "length" },
    { failureStep: "worker.result", providerCompletionReason: "length" },
    { failureStep: "worker.decision", timeout: true },
    { failureStep: "worker.result", timeout: true },
    { failureStep: "worker.decision", providerFailure: true },
    { failureStep: "worker.result", providerFailure: true },
  ];
  test.each(cases)(
    "$failureStep ($providerCompletionReason, timeout=$timeout, provider=$providerFailure) preserves child return and plan state through final response",
    async ({
      failureStep,
      providerCompletionReason,
      timeout,
      providerFailure,
    }) => {
      const script = createScript(
        failureStep,
        providerCompletionReason,
        timeout,
        providerFailure,
      );
      let next = 0;
      const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
        const entry = script[next++];
        expect(
          entry,
          `unexpected model step: ${input.modelStep}`,
        ).toBeDefined();
        expect(input.modelStep).toBe(entry!.step);
        const text =
          typeof entry!.output === "string"
            ? entry!.output
            : entry!.output(input);
        if (entry!.providerFailure) {
          throw new ModelGatewayInvocationError(
            "stream",
            `model_stream_error: ollama_stream_error: prediction aborted, token repeat limit reached ${REJECTED_OUTPUT}`,
          );
        }
        if (entry!.timeout) {
          await new Promise<never>((_resolve, reject) => {
            input.abortSignal!.addEventListener(
              "abort",
              () => reject(input.abortSignal!.reason),
              { once: true },
            );
          });
        }
        return {
          text,
          meta: { providerCompletionReason: entry!.providerCompletionReason },
        };
      }));
      const initialRequest = createInvalidOutputRequest(invoke);
      const request = timeout
        ? deriveTestRequestExecutionScope(initialRequest, {
            runnerConfig: {
              ...initialRequest.runnerConfig,
              steps: {
                ...initialRequest.runnerConfig.steps,
                [failureStep]: { timeoutMs: 5 },
              },
            },
          })
        : initialRequest;
      await expect(runRequestRunner(request)).resolves.toEqual({
        output: FINAL_OUTPUT,
      });
      expect(next).toBe(script.length);
      expect(rootWorkCalls(invoke)).toHaveLength(script.length + 1);
      expect(rootWorkCalls(invoke).map(([input]) => input.modelStep)).not.toContain(
        "degraded.finalization",
      );
      if (failureStep === "none") {
        const inputs = invoke.mock.calls.map(([input]) => input);
        const planning = inputs.find(input => supervisorFormatName(input) === "supervisor_fused_routing");
        expect(planning).toBeDefined();
        expect(JSON.stringify(planning?.format)).toContain('"create_plan"');
        expect(JSON.stringify(planning?.messages)).not.toContain("outputLimitExplanation");
      }
      if (providerCompletionReason) {
        const attempts = invoke.mock.calls
          .map(([input]) => input)
          .filter((input) => input.modelStep === failureStep);
        expect(attempts).toHaveLength(2);
        const [first, retry] = attempts.slice(-2);
        const notice = /cut off.*output token limit.*shorter.*complete/i;
        const messages = retry!.messages as readonly ChatMessage[];
        expect(retry!.format).toEqual(first!.format);
        expect(retry!.structuredOutputRepair).toBeUndefined();
        expect(JSON.stringify(retry!.messages)).not.toContain(REJECTED_OUTPUT);
        expect(messages.filter(({ content }) => notice.test(content))).toEqual([
          { role: "system", content: expect.stringMatching(notice) },
        ]);
        expect(messages.filter(({ content }) => !notice.test(content))).toEqual(first!.messages);
      }
      expect(script.filter((entry) => entry.timeout)).toHaveLength(
        timeout ? 1 : 0,
      );
      expect(script.filter((entry) => entry.providerFailure)).toHaveLength(
        providerFailure ? 1 : 0,
      );
      expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(
        FINAL_OUTPUT,
      );
      expect(request.modelGatewayClient!.invokeRaw).not.toHaveBeenCalled();
    },
  );
});
