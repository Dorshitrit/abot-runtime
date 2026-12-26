import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { isInvocationContextMessage } from "../../model-gateway/protocol/invocation-context.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestToolResultsView } from "../context/request-tool-results.js";
import { isRequestToolResultsMessageBoundToView } from "../context/request-tool-results-message-binding.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import {
  buildSupervisorDecisionInput,
  type SupervisorDecisionInputRequest,
} from "../steps/supervisor-decision/input.js";
import {
  buildSupervisorMemoryAuthoringInput,
  buildSupervisorResponseInput,
} from "../steps/supervisor-response/input.js";
import { SUPERVISOR_RESPONSE_RECOMMENDATION_KIND } from "../steps/supervisor-response/response-recommendation.js";
import {
  activeCoreSkillCall, commitSkillFixture, createCoreSkillContextFixture,
  CORE_SKILL_DOCUMENT,
} from "./support/core-skill-read-context-fixture.js";

const CURRENT_PROMPT = "Explain the distinction from the information above.";
const RESPONSE_RECOMMENDATION =
  "Explain that coordinates identify locations, whereas directions describe orientations.";
const request = {
  requestId: "response-recommendation-request",
  prompt: CURRENT_PROMPT,
  historyMessages: [
    {
      id: "history-user",
      role: "user",
      content: "A coordinate identifies a location.",
      createdAt: "2026-09-05T00:00:00.000Z",
    },
    {
      id: "history-assistant",
      role: "assistant",
      content: "A direction describes an orientation.",
      createdAt: "2026-09-05T00:00:01.000Z",
    },
  ],
  agentMode: "reasoning",
  shouldGenerateSessionTitle: false,
  runnerConfig: {
    models: {
      defaults: {
        profileId: "recommendation-test",
        steps: {
          "supervisor.decision": "recommendation-test",
          "supervisor.response": "recommendation-test",
        },
      },
    },
    context: {
      outputReserveTokens: 1_000,
      safetyReserveTokens: 200,
      attachmentReserveTokens: 100,
    },
    steps: {
      "supervisor.decision": { timeoutMs: 1_000 },
      "supervisor.response": { timeoutMs: 1_000 },
    },
  },
  modelPolicy: {
    providers: { test: { type: "ollama" } },
    profiles: {
      "recommendation-test": {
        provider: "test",
        model: "recommendation-test-model",
        contextWindowTokens: 8_000,
      },
    },
    defaults: { profileId: "recommendation-test" },
  },
} satisfies SupervisorDecisionInputRequest;

const EMPTY_RESULTS = {
  sourceRevision: 1,
  results: [],
} satisfies RequestToolResultsView;
const SETTLED_RESULTS = {
  sourceRevision: 3,
  results: [
    {
      executionId: "execution-1",
      callId: "call-2",
      invocationAttempt: 1,
      capabilityId: "example.observe",
      declaredEffect: "observation",
      outcome: "succeeded",
      summary: "The requested external state was observed.",
    },
  ],
} satisfies RequestToolResultsView;
const call = {
  rootCallId: "call-1",
  callId: "call-1",
  parentCallId: null,
  depth: 0,
  invocationAttempt: 2,
};
const resume = {
  callerCallId: "call-1",
  invocationAttempt: 2,
  returnedChildCallId: "call-2",
  returnedResultRef: "result-1",
  completedChildren: [
    {
      callerCallId: "call-1",
      childCallId: "call-2",
      resultRef: "result-1",
      roleId: "worker" as const,
      objective: "Observe the requested external state.",
      workingDirectory: ".",
      dependencyResultRefs: [],
      outcome: "completed" as const,
      summary: "The requested external state was observed.",
    },
  ],
};

function isRecommendationCapsule(message: ChatMessage): boolean {
  try {
    return (
      JSON.parse(message.content).kind ===
      SUPERVISOR_RESPONSE_RECOMMENDATION_KIND
    );
  } catch {
    return false;
  }
}

function responseMessages(responseRecommendation?: string): ChatMessage[] {
  return buildSupervisorResponseInput(request, {
    call,
    toolResults: EMPTY_RESULTS,
    ...(responseRecommendation === undefined ? {} : { responseRecommendation }),
  }).context.messages;
}

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

describe("Supervisor response-recommendation projection", () => {
  test("leaves interpretation of successful and failed receipts to the answer model", () => {
    const instructions = (results: RequestToolResultsView["results"]) => {
      const toolResults = { sourceRevision: 3, results };
      const { messages } = buildSupervisorResponseInput(request, { call, toolResults }).context;
      const receipts = messages.filter(message => isRequestToolResultsMessageBoundToView(message, toolResults));
      expect(receipts).toHaveLength(1);
      expect(messages.slice(-2)).toEqual([{ role: "user", content: CURRENT_PROMPT }, receipts[0]]);
      expect(JSON.parse(receipts[0]!.content)).toMatchObject({ authority: "reference_data", results });
      return messages[0]!.content;
    };
    const observation = SETTLED_RESULTS.results[0]!;
    const change = {
      ...observation, executionId: "execution-2", declaredEffect: "mixed",
      summary: "Updated the selected item.",
    } as const;
    const baseline = instructions([observation]);
    const confirmed = instructions([observation, change]);
    expect(confirmed).toBe(baseline);
    expect(confirmed).not.toBe(responseMessages()[0]!.content);
    expect(instructions([change, { ...change, executionId: "execution-3" }])).toBe(confirmed);
    expect(instructions([{ ...change, declaredEffect: "mutation" }])).toBe(baseline);
    expect(instructions([{ ...change, outcome: "failed" }])).toBe(baseline);
  });

  test("requests the recommendation only before any child return or settled tool result", () => {
    const initial = buildSupervisorDecisionInput(request, {
      toolResults: EMPTY_RESULTS,
    });
    const afterEffect = buildSupervisorDecisionInput(request, {
      toolResults: SETTLED_RESULTS,
    });
    const afterChild = buildSupervisorDecisionInput(request, {
      toolResults: EMPTY_RESULTS,
      resume,
      diagnostic: {
        requestId: request.requestId,
        modelStep: "supervisor.decision",
        ...call,
      },
    });
    expect(initial.includeResponseRecommendation).toBe(true);
    expect(afterEffect.includeResponseRecommendation).toBe(false);
    expect(afterChild.includeResponseRecommendation).toBe(false);
  });

  test("empty Skill-read history retains direct-response recommendations without discovery in routing", async () => {
    const fixture = await createCoreSkillContextFixture();
    const initial = fixture.input();
    const withCatalog = buildSupervisorDecisionInput(fixture.request, {
      toolResults: fixture.toolResults(), skillReadHead: fixture.ledger.current(),
    });
    expect(initial).toMatchObject({ includeResponseRecommendation: true });
    expect(withCatalog.includeResponseRecommendation).toBe(true);
    expect(JSON.stringify(withCatalog.format)).toContain('"responseRecommendation"');
    expect(JSON.stringify(withCatalog.context.messages)).not.toContain(CORE_SKILL_DOCUMENT.name);
  });

  test.each((["list_skills", "read_skills"] as const).flatMap((operation) =>
    (["completed", "failed"] as const).map((outcome) => ({ operation, outcome })),
  ))("retains direct-response recommendations after $operation with outcome $outcome", async ({ operation, outcome }) => {
    const fixture = await createCoreSkillContextFixture();
    const { content: _content, revision: _revision, ...metadata } = CORE_SKILL_DOCUMENT;
    await commitSkillFixture(fixture.ledger, {
      authority: "runtime", type: "record_skill_read", callId: "call-1", invocationAttempt: 1,
      steeringVersion: 0, operation,
      selectors: operation === "read_skills" ? [CORE_SKILL_DOCUMENT.skillId] : [],
      result: outcome === "failed"
        ? { outcome, skills: [], errorCode: "knowledge_skill_not_found" }
        : { outcome, skills: [operation === "read_skills" ? CORE_SKILL_DOCUMENT : metadata] },
    });
    const input = fixture.input();
    expect(input).toMatchObject({ includeResponseRecommendation: true });
    expect(JSON.stringify(input.format)).toContain('"responseRecommendation"');
    const active = activeCoreSkillCall(fixture.ledger);
    const response = buildSupervisorResponseInput(fixture.request, {
      call: {
        rootCallId: active.callId, callId: active.callId, parentCallId: null,
        depth: 0, invocationAttempt: active.activationCount,
      },
      toolResults: fixture.toolResults(), skillReadHead: fixture.ledger.current(),
      responseRecommendation: RESPONSE_RECOMMENDATION,
    });
    const capsules = response.context.messages.filter(isRecommendationCapsule);
    expect(capsules).toHaveLength(1);
    expect(JSON.parse(capsules[0]!.content).responseRecommendation).toBe(RESPONSE_RECOMMENDATION);
  });

  test("adds one passive reference bound to this call without adding user intent", () => {
    const baseline = responseMessages();
    const projected = responseMessages(RESPONSE_RECOMMENDATION);
    const capsules = projected.filter(isRecommendationCapsule);
    expect(capsules).toHaveLength(1);
    expect(capsules[0].role).toBe("system");
    expect(isInvocationContextMessage(capsules[0])).toBe(true);
    expect(isInvocationContextMessage({ ...capsules[0] })).toBe(false);
    expect(JSON.parse(capsules[0].content)).toMatchObject({
      kind: SUPERVISOR_RESPONSE_RECOMMENDATION_KIND,
      authority: "accepted_supervisor_decision",
      purpose: "guide_direct_response_content",
      applicability: "current_direct_response_only",
      callId: call.callId,
      invocationAttempt: call.invocationAttempt,
      responseRecommendation: RESPONSE_RECOMMENDATION,
      limitations: expect.any(String),
    });
    expect(projected.filter((message) => message.role === "user")).toEqual(
      baseline.filter((message) => message.role === "user"),
    );
    expect(projected.filter((message) => message.role !== "system")).toEqual(
      baseline.filter((message) => message.role !== "system"),
    );
    expect(
      projected.filter(
        (message) =>
          message.role === "user" && message.content === CURRENT_PROMPT,
      ),
    ).toHaveLength(1);
    expect(projected.at(-1)).toEqual({ role: "user", content: CURRENT_PROMPT });
  });

  test("omitting the recommendation preserves response messages and history selection", () => {
    const baseline = buildSupervisorResponseInput(request, {
      call,
      toolResults: EMPTY_RESULTS,
    });
    const omitted = buildSupervisorResponseInput(request, {
      call,
      toolResults: EMPTY_RESULTS,
      responseRecommendation: undefined,
    });
    expect(omitted.context.messages).toEqual(baseline.context.messages);
    expect(omitted.context.selectedHistoryMessageIds).toEqual(
      baseline.context.selectedHistoryMessageIds,
    );
    expect(omitted.context.messages.some(isRecommendationCapsule)).toBe(false);
  });

  test("keeps the no-save outcome bound to the preceding skill attempt", () => {
    const response = buildSupervisorResponseInput(request, {
      call, toolResults: EMPTY_RESULTS,
      responseRecommendation: RESPONSE_RECOMMENDATION,
      responseRecommendationOrigin: "skill_authoring_no_save",
    });
    const [notice] = response.context.messages.filter(isRecommendationCapsule);
    expect(JSON.parse(notice!.content).outcome).toBe("no_save");
    expect(isInvocationContextMessage(notice!)).toBe(false);
  });

  test("keeps the recommendation out of memory-candidate authoring", () => {
    const baseline = buildSupervisorMemoryAuthoringInput(request, {
      call,
      toolResults: EMPTY_RESULTS,
    });
    const withReason = buildSupervisorMemoryAuthoringInput(request, {
      call,
      toolResults: EMPTY_RESULTS,
      responseRecommendation: RESPONSE_RECOMMENDATION,
    });
    expect(withReason.context.messages).toEqual(baseline.context.messages);
    expect(withReason.context.messages.some(isRecommendationCapsule)).toBe(
      false,
    );
    expect(
      withReason.context.messages.some((message) =>
        message.content.includes(RESPONSE_RECOMMENDATION),
      ),
    ).toBe(false);
  });

  test("preserves a recommendation at the exact character budget", () => {
    const responseRecommendation = "x".repeat(300);
    const capsule = responseMessages(responseRecommendation).find(
      isRecommendationCapsule,
    );
    expect(capsule).toBeDefined();
    expect(JSON.parse(capsule!.content).responseRecommendation).toBe(
      responseRecommendation,
    );
  });

  test.each(["", "   ", "x".repeat(301)])(
    "rejects an invalid supplied recommendation: %j",
    (responseRecommendation) => {
      expect(() => responseMessages(responseRecommendation)).toThrow(
        "supervisor_response_recommendation_invalid",
      );
    },
  );

  test.each([
    { toolResults: EMPTY_RESULTS, resume },
    { toolResults: SETTLED_RESULTS },
  ])(
    "rejects a supplied recommendation after a child return or tool evidence",
    (options) => {
      expect(() =>
        buildSupervisorResponseInput(request, {
          call,
          ...options,
          responseRecommendation: RESPONSE_RECOMMENDATION,
        }),
      ).toThrow("supervisor_response_recommendation_scope_invalid");
    },
  );
});
