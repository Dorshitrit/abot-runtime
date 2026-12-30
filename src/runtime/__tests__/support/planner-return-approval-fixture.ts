import { workerFusedReply } from "./worker-evidence-script.js";
import { expect, vi } from "vitest";
import { readInvalidOutputCapsules } from "./invalid-output-request.js";
import type { ModelGatewayClient } from "../../ports.js";
import { SUPERVISOR_WORKER_V1_EXECUTION_POLICY } from "../../request/role-executor-composition.js";
import { createApprovalRunnerFixture } from "./request-approval-runner-fixture.js";
import { createRequestSteeringInbox } from "../../request/request-steering.js";
import {
  deriveTestRequestExecutionScope,
  rebindTestRequestExecutionPolicy,
} from "./request-execution-scope.js";
import { withSupervisorPreparation } from "./supervisor-model-phases.js";

const planSummary = "Coordinate the exact original target action.";
export const workerObjective = "Observe the original target and report its outcome.";
const decision = (value: unknown) => JSON.stringify({ decision: value });

export function createSupervisorPlanApprovalFixture(approved: boolean) {
  const approval = createApprovalRunnerFixture();
  const onEvent = vi.fn();
  const summary = approved
    ? "The original target was observed."
    : "The user declined the original target action.";
  const invokeRaw = vi.fn<ModelGatewayClient["invokeRaw"]>(async () => {
    throw new Error("unexpected raw gateway call");
  });
  let routeCount = 0;
  let workerCount = 0;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(
    withSupervisorPreparation(async (input) => {
      if (input.modelStep === "supervisor.decision") {
        routeCount += 1;
        if (routeCount === 1) return {
          text: decision({
            action: "create_plan",
            plan: {
              summary: planSummary,
              items: [
                { title: "Observe", objective: workerObjective, workerCapabilityScope: { catalogGroupIds: ["other"] } },
                { title: "Interpret", objective: "Interpret the prior observation.", workerCapabilityScope: { catalogGroupIds: ["other"] } },
              ],
            },
          }),
          meta: {},
        };
        const children = readInvalidOutputCapsules(input, "runtime_child_result");
        expect(children).toMatchObject([
          { childCallId: "call-2", callerCallId: "call-1", resultRef: "result-1" },
          { childCallId: "call-3", callerCallId: "call-1", resultRef: "result-2", dependencyResultRefs: ["result-1"] },
        ]);
        expect(JSON.parse(children[0]!.summary)).toMatchObject({
          kind: "runtime_worker_execution_report_v1",
          executionOutcomes: [{ capabilityId: "fixture.observe", outcome: approved ? "succeeded" : "failed" }],
        });
        return { text: decision({ action: "respond" }), meta: {} };
      }
      if (input.modelStep === "worker.decision") {
        workerCount += 1;
        if (workerCount === 3) {
          const assignment = readInvalidOutputCapsules(input, "runtime_worker_assignment").at(-1)!;
          expect(assignment).toMatchObject({ callId: "call-3", parentCallId: "call-1" });
          const previous = readInvalidOutputCapsules(input, "runtime_request_tool_results_v1")
            .filter((packet) => packet.source === "previous_worker");
          expect(previous).toMatchObject([{
            dependencyResults: [{ resultRef: "result-1", producerCallId: "call-2" }],
            results: [{ executionId: "capability-execution-1", outcome: approved ? "succeeded" : "failed" }],
          }]);
          return workerFusedReply(input, { action: "return_result" }, summary);
        }
        return workerFusedReply(input,
            workerCount === 1
              ? {
                  action: "invoke_capability",
                  capabilityId: "fixture.observe",
                  intent: "Observe the original target.",
                }
              : { action: "return_result" },
        );
      }
      if (input.modelStep === "capability.controls")
        return {
          text: decision({ action: "invoke_capability", controls: {} }),
          meta: {},
        };
      if (input.modelStep === "supervisor.response")
        return { text: "The delegated action settled.", meta: {} };
      throw new Error(`unexpected model step: ${input.modelStep}`);
    }),
  );
  let requestCount = 0;
  const makeRequest = () => {
    const requestSteering = requestCount++ === 0
      ? approval.requestSteering
      : createRequestSteeringInbox({ requestId: "runner-approval" });
    if (requestSteering !== approval.requestSteering) {
      for (const update of approval.requestSteering.snapshot().updates)
        requestSteering.append(update);
    }
    return deriveTestRequestExecutionScope(
      rebindTestRequestExecutionPolicy(
        approval.makeRequest(),
        SUPERVISOR_WORKER_V1_EXECUTION_POLICY,
      ),
      {
        requestSteering,
        runnerConfig: {
          models: { defaults: { profileId: "unused", steps: {} } },
          context: {
            outputReserveTokens: 128,
            safetyReserveTokens: 64,
            attachmentReserveTokens: 32,
          },
          steps: {
            "supervisor.decision": { timeoutMs: 20_000 },
            "supervisor.response": { timeoutMs: 20_000 },
            "worker.evidence": { timeoutMs: 20_000 },
            "worker.decision": { timeoutMs: 20_000 },
            "worker.result": { timeoutMs: 20_000 },
            "capability.controls": { timeoutMs: 20_000 },
          },
        },
        modelPolicy: {
          providers: { local: { type: "ollama" } },
          profiles: {
            unused: {
              provider: "local",
              model: "test",
              contextWindowTokens: 32_000,
            },
          },
          defaults: { profileId: "unused", steps: {} },
        },
        modelGatewayClient: { invoke, invokeRaw },
        onEvent,
      },
    );
  };
  const events = (eventName: string) =>
    onEvent.mock.calls
      .filter(([name]) => name === eventName)
      .map(([, payload]) => payload);
  return { ...approval, makeRequest, invoke, invokeRaw, events };
}
