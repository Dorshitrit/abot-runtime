import { afterEach, beforeEach, expect, test } from "vitest";
import { isInvocationContextMessage } from "../../model-gateway/protocol/invocation-context.js";
import { buildRequestTemporalContextMessage } from "../context/request-temporal-context.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { buildExecutionAgentResponseInput } from "../steps/execution-agent/response-input.js";
import { buildSupervisorMemoryAuthoringInput, buildSupervisorResponseInput } from "../steps/supervisor-response/input.js";
import { SUPERVISOR_RESPONSE_RECOMMENDATION_KIND } from "../steps/supervisor-response/response-recommendation.js";
import { SCHEDULED_EXECUTION_CONTEXT_KIND } from "../context/scheduled-execution-context.js";
import { createRootCompactionFixture } from "./support/root-compaction-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

const temporalContext = Object.freeze({ currentDateTime: "2026-12-17 09:00:00 GMT", timeZone: "UTC" });
const anchor = buildRequestTemporalContextMessage(temporalContext);
const scheduledExecution = Object.freeze({
  jobId: "job-status", runId: "run-status-1", title: "Status", triggerType: "schedule" as const,
  scheduledAt: "2026-12-17T09:00:00.000Z",
});

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

async function executionAgentInputs() {
  const fixture = await createRootCompactionFixture("execution-agent-v1", {
    noActiveEvidence: true, temporalContext,
  });
  const options = {
    head: fixture.head, call: fixture.call, steeringSnapshot: { version: 0, updates: [] },
    includeAcknowledgement: false, includeTitle: false, allowPlanner: true, allowAuditor: true,
  };
  return {
    request: fixture.request,
    decision: buildExecutionAgentInput(fixture.request, options).messages,
    response: buildExecutionAgentResponseInput(fixture.request, options).messages,
    untimedResponse: buildExecutionAgentResponseInput(
      deriveTestRequestExecutionScope(fixture.request, { temporalContext: undefined }), options,
    ).messages,
    scheduledResponse: buildExecutionAgentResponseInput(
      deriveTestRequestExecutionScope(fixture.request, { scheduledExecution }), options,
    ).messages,
  };
}

async function supervisorInputs() {
  const { request, call } = await createRootCompactionFixture("supervisor-worker-v1", {
    noActiveEvidence: true, temporalContext,
  });
  const options = {
    call: {
      rootCallId: call.callId, callId: call.callId, parentCallId: call.parentCallId,
      depth: call.depth, invocationAttempt: call.activationCount,
    },
    toolResults: { sourceRevision: 0, results: [] },
  };
  const { temporalContext: _time, ...untimedRequest } = request;
  return {
    request,
    response: buildSupervisorResponseInput(request, options).context.messages,
    untimedResponse: buildSupervisorResponseInput(untimedRequest, options).context.messages,
    recommendedResponse: buildSupervisorResponseInput(request, {
      ...options, responseRecommendation: "State the date the user asked about.",
    }).context.messages,
    scheduledResponse: buildSupervisorResponseInput({ ...request, scheduledExecution }, options).context.messages,
    memoryAuthoring: buildSupervisorMemoryAuthoringInput(request, options).context.messages,
  };
}

test("the EA answer step receives the same request time as the decision step, once", async () => {
  const { request, decision, response } = await executionAgentInputs();
  for (const messages of [decision, response])
    expect(messages.filter(({ content }) => content === anchor.content)).toEqual([anchor]);
  expect(response.filter(({ role, content }) => role === "user" && content === request.prompt)).toHaveLength(1);
});

test("the request time changes nothing else in the EA answer input", async () => {
  const { response, untimedResponse } = await executionAgentInputs();
  expect(untimedResponse.some(({ content }) => content === anchor.content)).toBe(false);
  expect(response.filter(({ content }) => content !== anchor.content)).toEqual(untimedResponse);
});

test("the SUPER answer step receives the request time once and nothing else changes", async () => {
  const { request, response, untimedResponse } = await supervisorInputs();
  expect(response.filter(({ content }) => content === anchor.content)).toEqual([anchor]);
  expect(response.filter(({ role, content }) => role === "user" && content === request.prompt)).toHaveLength(1);
  expect(untimedResponse.some(({ content }) => content === anchor.content)).toBe(false);
  expect(response.filter(({ content }) => content !== anchor.content)).toEqual(untimedResponse);
});

test("the request time reaches both answer steps as a marked runtime message", async () => {
  const answerInputs = [(await executionAgentInputs()).response, (await supervisorInputs()).response];
  for (const messages of answerInputs) {
    const capsule = messages.find(({ content }) => content === anchor.content);
    expect(capsule && isInvocationContextMessage(capsule)).toBe(true);
  }
});

test("a SUPER direct reply reads the request time ahead of the entry recommendation", async () => {
  const { recommendedResponse } = await supervisorInputs();
  expect(recommendedResponse.filter(({ content }) => content === anchor.content)).toEqual([anchor]);
  const next = recommendedResponse[recommendedResponse.findIndex(({ content }) => content === anchor.content) + 1]!;
  expect(JSON.parse(next.content)).toMatchObject({ kind: SUPERVISOR_RESPONSE_RECOMMENDATION_KIND });
});

test("a scheduled run keeps the request time in both answer steps", async () => {
  const answerInputs = [(await executionAgentInputs()).scheduledResponse, (await supervisorInputs()).scheduledResponse];
  for (const messages of answerInputs) {
    expect(messages.some(({ content }) => content.includes(SCHEDULED_EXECUTION_CONTEXT_KIND))).toBe(true);
    expect(messages.filter(({ content }) => content === anchor.content)).toEqual([anchor]);
  }
});

test("the separate SUPER memory-authoring call stays without the request time", async () => {
  const { memoryAuthoring } = await supervisorInputs();
  expect(memoryAuthoring.length).toBeGreaterThan(0);
  expect(memoryAuthoring.some(({ content }) => content === anchor.content)).toBe(false);
});
