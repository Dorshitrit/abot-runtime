import { workerFusedDecision } from "./support/worker-evidence-script.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { projectLongTermMemoryMessage } from "../long-term-memory/projection.js";
import {
  createMemoryRecallHarness,
  FINAL_RESPONSE,
  jsonMessages,
  MEMORY_RECORD,
  modelMessages,
  REQUEST_PROMPT,
  recallCapsules,
  RECALL_QUERY,
} from "./support/memory-recall-runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

const PLAN_SUMMARY =
  "Coordinate one bounded result from supplied knowledge.";
const WORKER_OBJECTIVE = "Explain the supplied architectural distinction.";
const WORKER_RESULT =
  "The owner controls canonical state; the adapter executes effects.";
const FOLLOWUP_OBJECTIVE = "Describe one consequence of the distinction.";
const FOLLOWUP_RESULT = "Only the owner commits the adapter result.";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => {
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

test.each([false, true])(
  "keeps context on the root across the planned and direct Worker returns (scheduled: %s)",
  async (scheduled) => {
    const scheduledExecution = Object.freeze({
      jobId: "root-only-job",
      runId: "root-only-run",
      title: "Saved root task",
      scheduledAt: "2026-09-06T12:00:00.000Z",
      triggerType: "schedule" as const,
    });
    let supervisorCount = 0;
    const harness = createMemoryRecallHarness({
      policy: "supervisor-worker-v1",
      classifyProcedure: () => ({ requiresProcedure: true }),
      delegate: () => ({
        action: "create_plan",
        plan: { summary: PLAN_SUMMARY, items: [{ title: "Explain the distinction", objective: WORKER_OBJECTIVE }] },
      }),
      retrieve: async () => ({ available: true, records: [MEMORY_RECORD],
        message: projectLongTermMemoryMessage([MEMORY_RECORD])! }),
      onInput(input) {
        const isRootDecision = input.modelStep === "supervisor.decision";
        const isRootResponse =
          input.modelStep === "supervisor.response" && !input.format;
        if (isRootDecision && recallCapsules(input).length > 0) {
          const messages = modelMessages(input);
          const recallIndex = messages.findIndex(
            (message) => message.role === "tool" && message.toolName === "recall_memory",
          );
          const childIndexes = messages.flatMap(({ content }, index) =>
            content.includes('"kind":"runtime_child_result"') ? [index] : []);
          expect(recallIndex).toBeGreaterThan(messages.findIndex(
            ({ role, content }) => role === "user" && content === REQUEST_PROMPT,
          ));
          expect(childIndexes.length).toBeGreaterThan(0);
          expect(recallIndex).toBeGreaterThan(childIndexes[0]!);
          if (childIndexes.length > 1) expect(recallIndex).toBeLessThan(childIndexes.at(-1)!);
        }
        const origins = jsonMessages(input).filter(
          ({ kind }) => kind === "runtime_scheduled_execution_v1",
        );
        if (scheduled && (isRootDecision || isRootResponse)) {
          expect(origins).toEqual([
            {
              kind: "runtime_scheduled_execution_v1",
              authority: "runtime_scheduler",
              purpose: "execute_saved_task_for_current_run",
              requestId: harness.request.requestId,
              jobId: scheduledExecution.jobId,
              runId: scheduledExecution.runId,
              scheduledAt: scheduledExecution.scheduledAt,
              triggerType: scheduledExecution.triggerType,
              presenceEffect:
                "execution_origin_only_not_new_intent_authorization_or_completion",
            },
          ]);
        } else {
          expect(origins).toEqual([]);
          expect(JSON.stringify(input.messages)).not.toContain(
            scheduledExecution.jobId,
          );
        }
        if (input.modelStep === "supervisor.response") {
          expect(recallCapsules(input)).toEqual([
            expect.objectContaining({
              authority: "passive_reference",
              callId: "call-1",
              steeringVersion: 0,
              recalls: [expect.objectContaining({ memories: [MEMORY_RECORD] })],
            }),
          ]);
          expect(
            jsonMessages(input).some(
              ({ kind }) =>
                kind === "runtime_supervisor_response_recommendation_v1",
            ),
          ).toBe(false);
          expect(
            jsonMessages(input).some(
              ({ kind }) => kind === "runtime_child_result",
            ),
          ).toBe(true);
          expect(
            modelMessages(input).filter(
              ({ role, content }) =>
                role === "user" && content === REQUEST_PROMPT,
            ),
          ).toHaveLength(1);
        }
        const delegatedSteps = [
          "worker.decision",
          "worker.result",
        ];
        if (!delegatedSteps.includes(String(input.modelStep))) return;
        expect(recallCapsules(input)).toEqual([]);
        expect(JSON.stringify(input.messages)).not.toContain(
          MEMORY_RECORD.content,
        );
      },
      decide(input) {
        if (input.modelStep === "supervisor.decision") {
          supervisorCount += 1;
          if (supervisorCount === 1) {
            expect(modelMessages(input)).toContainEqual(projectLongTermMemoryMessage([MEMORY_RECORD]));
            expect(harness.memory.retrieve).toHaveBeenCalledOnce();
            return {
              action: "recall_memory",
              query: RECALL_QUERY,
              acknowledgement:
                "I will recall context and coordinate the explanation.",
            };
          }
          if (supervisorCount === 2) {
            expect(harness.getAdapters).toHaveBeenCalledOnce();
          }
          expect(recallCapsules(input)).toEqual([
            expect.objectContaining({
              callId: "call-1",
              recalls: [
                expect.objectContaining({
                  query: RECALL_QUERY,
                  outcome: "found",
                  memories: [MEMORY_RECORD],
                }),
              ],
            }),
          ]);
          const returned = jsonMessages(input)
            .filter(({ kind }) => kind === "runtime_child_result")
            .at(-1);
          if (supervisorCount === 2) {
            expect(returned).toMatchObject({
              callerCallId: "call-1",
              childCallId: "call-2",
              resultRef: "result-1",
              roleId: "worker",
              summary: WORKER_RESULT,
              workReceipt: { kind: "work_result_v1", producerCallId: "call-2" },
            });
            expect(JSON.stringify(input.format)).not.toContain('"reviewer"');
            return { action: "invoke_role", roleId: "worker", objective: FOLLOWUP_OBJECTIVE };
          }
          expect(returned).toMatchObject({
            callerCallId: "call-1",
            childCallId: "call-3",
            resultRef: "result-2",
            roleId: "worker",
            outcome: "completed",
            workReceipt: { kind: "work_result_v1", producerCallId: "call-3" },
          });
          expect(returned?.summary).toContain(FOLLOWUP_RESULT);
          return { action: "respond" };
        }
        if (input.modelStep === "worker.decision") {
          if (supervisorCount === 2) {
            expect(jsonMessages(input).find(({ kind }) => kind === "runtime_worker_assignment"))
              .toMatchObject({ parentCallId: "call-1", objective: FOLLOWUP_OBJECTIVE });
            return workerFusedDecision(input, { action: "return_result" }, FOLLOWUP_RESULT);
          }
          const assignment = jsonMessages(input).find(({ kind }) => kind === "runtime_worker_assignment");
          expect(assignment).toMatchObject({ parentCallId: "call-1", objective: WORKER_OBJECTIVE });
          expect(assignment).not.toHaveProperty("workingDirectory");
          expect(JSON.stringify(input.messages)).not.toContain(PLAN_SUMMARY);
          return workerFusedDecision(input, { action: "return_result" });
        }
        expect(input.modelStep).toBe("worker.result");
        return WORKER_RESULT;
      },
    });
    const request = scheduled
      ? deriveTestRequestExecutionScope(harness.request, { scheduledExecution })
      : harness.request;
    await expect(runRequestRunner(request)).resolves.toMatchObject({
      output: FINAL_RESPONSE,
    });
    const modelSteps = harness.invoke.mock.calls
      .map(([input]) => input.modelStep);
    expect(supervisorCount).toBe(4);
    expect(modelSteps).toEqual([
      "worker.decision",
      "worker.result",
      "supervisor.decision",
      "supervisor.decision",
      "worker.decision",
      "supervisor.decision",
      "supervisor.decision",
      "supervisor.response",
    ]);
    expect(harness.memory.retrieve).toHaveBeenCalledTimes(2);
    expect(harness.invokeRaw).not.toHaveBeenCalled();
    expect(harness.request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(
      FINAL_RESPONSE,
    );
  },
);
