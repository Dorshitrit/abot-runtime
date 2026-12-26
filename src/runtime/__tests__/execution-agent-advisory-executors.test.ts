import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { buildExecutionDecisionStateMessage } from "../steps/execution-agent/state-context.js";

import type { ModelGatewayClient } from "../ports.js";
import type { RequestRunnerConfig } from "../config/runner/contracts.js";
import {
  createRoleCallLedger,
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  ROLE_CALL_RESPONSE_MAX_LENGTH,
  ROLE_CALL_RESULT_MAX_LENGTH,
  type RoleCallFrame,
  type RoleCallLedger,
  type RoleCallLedgerCommand,
  type RoleCallLedgerHead,
} from "../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../request/execution-scope.js";
import {
  createTestRequestExecutionScope,
  deriveTestRequestExecutionScope,
} from "./support/request-execution-scope.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import {
  EXECUTION_AGENT_ROLE_EXECUTORS,
  EXECUTION_AGENT_V1_EXECUTION_POLICY,
} from "../request/role-executor-composition.js";
import {
  AUDITOR_DECISION_MODEL_STEP,
  EXECUTION_AGENT_ROOT_AUDIT_CRITERION_ID,
  encodeExecutionAgentAuditObjective,
} from "../steps/auditor-decision/index.js";
import {
  PLANNER_GRAPH_MODEL_STEP,
  parsePlannerGraphOutput,
} from "../steps/planner-graph/index.js";

const runnerConfig: RequestRunnerConfig = {
  models: {
    defaults: {
      profileId: "runtime-default",
      steps: {
        [PLANNER_GRAPH_MODEL_STEP]: PLANNER_GRAPH_MODEL_STEP,
        [AUDITOR_DECISION_MODEL_STEP]: AUDITOR_DECISION_MODEL_STEP,
      },
    },
  },
  context: {
    outputReserveTokens: 1_000,
    safetyReserveTokens: 200,
    attachmentReserveTokens: 100,
  },
  steps: {
    [PLANNER_GRAPH_MODEL_STEP]: { timeoutMs: 20_000 },
    [AUDITOR_DECISION_MODEL_STEP]: { timeoutMs: 20_000 },
  },
};

const modelPolicy = {
  providers: { local: { type: "ollama" as const } },
  profiles: {
    "runtime-default": {
      provider: "local",
      model: "runtime-default:latest",
      contextWindowTokens: 32_000,
      supportsThinking: true,
    },
  },
  defaults: {
    profileId: "runtime-default",
    steps: {
      [PLANNER_GRAPH_MODEL_STEP]: PLANNER_GRAPH_MODEL_STEP,
      [AUDITOR_DECISION_MODEL_STEP]: AUDITOR_DECISION_MODEL_STEP,
    },
  },
};

const proposal = Object.freeze({
  summary: "Produce two independently accepted outcomes.",
  nodes: Object.freeze([
    Object.freeze({
      localId: "alpha",
      title: "Alpha",
      objective: "Produce alpha.",
      dependsOn: Object.freeze([]),
      acceptanceCriteria: Object.freeze([
        Object.freeze({
          localId: "alpha_exists",
          description: "Alpha exists.",
          verification: "mechanical" as const,
        }),
      ]),
    }),
    Object.freeze({
      localId: "beta",
      title: "Beta",
      objective: "Produce beta.",
      dependsOn: Object.freeze([]),
      acceptanceCriteria: Object.freeze([
        Object.freeze({
          localId: "beta_quality",
          description: "Beta is coherent.",
          verification: "semantic" as const,
        }),
      ]),
    }),
  ]),
});

beforeEach(() => {
  configureDebugLogger({ enabled: false });
});

afterEach(() => {
  resetDebugLoggerConfig();
});

function createRequest(
  requestId: string,
  invoke: ModelGatewayClient["invoke"] = vi.fn(async () => ({
    text: JSON.stringify({ decision: proposal }),
    meta: {},
  })),
): RequestExecutionScope {
  return createTestRequestExecutionScope({
    requestId,
    sessionId: `${requestId}-session`,
    prompt: "Create the exact requested outcome.",
    historyMessages: [],
    shouldGenerateSessionTitle: false,
    runnerConfig,
    agentMode: "reasoning",
    modelPolicy,
    modelGatewayClient: { invoke, invokeRaw: vi.fn() },
    workerCapabilityProvider: {
      getDescriptors: () => Object.freeze([]),
      getAdapters: () => Object.freeze([]),
    },
    toolPermissionMode: "full_access",
    abortSignal: new AbortController().signal,
    onAcknowledgement: vi.fn(),
    onSessionTitle: vi.fn(async () => undefined),
    onThinkingDelta: vi.fn(),
    onThinkingTrace: vi.fn(),
    onAnswerToken: vi.fn(),
    onEvent: vi.fn(),
  });
}

async function createLedger(requestId: string): Promise<RoleCallLedger> {
  const ledger = createRoleCallLedger({
    requestId,
    policy: {
      authority: EXECUTION_AGENT_V1_EXECUTION_POLICY.authority,
      limits: {
        maxDepth: 4,
        maxCalls: 8,
        maxCapabilityExecutions: 32,
        maxObjectiveChars: ROLE_CALL_OBJECTIVE_MAX_LENGTH,
        maxResultChars: ROLE_CALL_RESULT_MAX_LENGTH,
        maxResponseChars: ROLE_CALL_RESPONSE_MAX_LENGTH,
      },
    },
  });
  await commit(ledger, { authority: "runtime", type: "create_root" });
  return ledger;
}

async function settleRootCapability(
  ledger: RoleCallLedger,
  content: string,
  exactContent: string = content,
): Promise<void> {
  const root = requireActiveCall(ledger.current());
  const begun = await ledger.apply({
    expectedHead: ledger.current(),
    command: {
      authority: "active_role",
      type: "begin_capability_execution",
      callId: root.callId,
      invocationAttempt: root.activationCount,
      capabilityId: "example.observe",
      declaredEffect: "observation",
      intent: "Observe the exact requested state.",
      controlsJson: "{}",
    },
  });
  if (!begun.ok || begun.effect.type !== "capability_execution_begun") {
    throw new Error("test_capability_begin_failed");
  }
  await commit(ledger, {
    authority: "runtime",
    type: "settle_capability_execution",
    callId: root.callId,
    executionId: begun.effect.executionId,
    outcome: "succeeded",
    summary: "Observed the exact requested state.",
    content,
    references: [{ kind: "tool_target", target: "result.txt" }],
    exactResult: {
      kind: "generic_capability_result_v1",
      authority: "capability_adapter",
      status: "executed",
      ok: true,
      payload: {
        outcome: "succeeded",
        summary: "Observed the exact requested state.",
        content: exactContent,
      },
      references: [{ kind: "tool_target", target: "result.txt" }],
    },
  });
}

async function commit(
  ledger: RoleCallLedger,
  command: RoleCallLedgerCommand,
): Promise<RoleCallLedgerHead> {
  const result = await ledger.apply({
    expectedHead: ledger.current(),
    command,
  });
  if (!result.ok) throw new Error(`test_commit_failed:${result.code}`);
  return result.head;
}

function createFailingAdvisoryRequest(
  requestId: string,
  modelStep: "planner.graph" | "auditor.decision",
  failure: "invalid" | "incomplete" | "timeout",
) {
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async (input) => {
    if (failure === "timeout") {
      await new Promise<never>((_resolve, reject) => {
        input.abortSignal!.addEventListener(
          "abort",
          () => reject(input.abortSignal!.reason),
          { once: true },
        );
      });
    }
    return {
      text: "not-json",
      meta:
        failure === "incomplete" ? { providerCompletionReason: "length" } : {},
    };
  });
  const request = createRequest(requestId, invoke);
  return {
    invoke,
    request: deriveTestRequestExecutionScope(request, {
      runnerConfig: {
        ...runnerConfig,
        steps: { ...runnerConfig.steps, [modelStep]: { timeoutMs: 5 } },
      },
    }),
  };
}

function requireActiveCall(head: RoleCallLedgerHead): RoleCallFrame {
  const call = head.state.calls.find(
    (candidate) => candidate.callId === head.state.activeCallId,
  );
  if (!call) throw new Error("test_active_call_missing");
  return call;
}

describe("execution-agent advisory Planner", () => {
  test("accepts a typed parallel graph and an explicit decline", () => {
    expect(
      parsePlannerGraphOutput(JSON.stringify({ decision: proposal }), {
        maxPlanNodes: 16,
        maxCriteriaPerNode: 8,
      }),
    ).toMatchObject({
      ok: true,
      decision: { outcome: "proposal", proposal },
    });
    expect(
      parsePlannerGraphOutput(
        JSON.stringify({
          decision: {
            action: "decline",
            reason: "Only one honest terminal deliverable exists.",
          },
        }),
        { maxPlanNodes: 16, maxCriteriaPerNode: 8 },
      ),
    ).toEqual({
      ok: true,
      decision: {
        outcome: "decline",
        reason: "Only one honest terminal deliverable exists.",
      },
    });
  });

  test("rejects a cyclic proposal at the advisory contract", () => {
    const cyclic = {
      ...proposal,
      nodes: [
        { ...proposal.nodes[0], dependsOn: ["beta"] },
        { ...proposal.nodes[1], dependsOn: ["alpha"] },
      ],
    };
    expect(
      parsePlannerGraphOutput(JSON.stringify({ decision: cyclic }), {
        maxPlanNodes: 16,
        maxCriteriaPerNode: 8,
      }),
    ).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "cyclic_plan_graph" }),
      ]),
    });
  });

  test.each([
    ["invalid", "invalid_planner_graph", 3],
    ["incomplete", "output_incomplete", 2],
    ["timeout", "planner_graph_timeout", 1],
  ] as const)(
    "settles %s model output as a passive failed result",
    async (failure, reason, attempts) => {
      const ledger = await createLedger("planner-invalid-request");
      const callerCall = requireActiveCall(ledger.current());
      const { request, invoke } = createFailingAdvisoryRequest(
        "planner-invalid-request",
        PLANNER_GRAPH_MODEL_STEP,
        failure,
      );

      await expect(
        EXECUTION_AGENT_ROLE_EXECUTORS.invokeChild({
          requestId: "planner-invalid-request",
          context: request,
          callerCall,
          ledger,
          expectedHead: ledger.current(),
          roleId: "planner",
          objective: "Advise on a bounded decomposition.",
          turnCount: 0,
        }),
      ).resolves.toMatchObject({
        execution: {
          kind: "terminal",
          outcome: "failed",
          summary: expect.stringContaining(
            JSON.stringify({ reason }).slice(1, -1),
          ),
        },
      });
      expect(invoke).toHaveBeenCalledTimes(attempts);
      expect(invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(
        Array(attempts).fill(PLANNER_GRAPH_MODEL_STEP),
      );
      expect(invoke.mock.calls[0]?.[0].format).toMatchObject({
        name: "planner_graph_proposal",
      });
      expect(ledger.current().state.activeCallId).toBe(callerCall.callId);
      expect(ledger.current().state.results).toMatchObject([
        { roleId: "planner", outcome: "failed" },
      ]);
      const head = ledger.current();
      const result = head.state.results[0]!;
      for (const refs of [[], [result.resultRef]]) {
        const message = buildExecutionDecisionStateMessage(head, requireActiveCall(head), undefined, undefined, refs);
        const [view] = JSON.parse(message.content).completedSubordinateResults;
        if (failure === "incomplete") expect(view.outputLimitExplanation).toMatch(/output tokens.*finish/i);
        else expect(view).not.toHaveProperty("outputLimitExplanation");
        if (refs.length) expect(view).not.toHaveProperty("summary");
        else expect(view.summary).toBe(result.summary);
      }
    },
  );
});

describe("execution-agent advisory Auditor", () => {
  test.each([
    ["invalid", "invalid_auditor_decision", 3],
    ["incomplete", "output_incomplete", 2],
    ["timeout", "auditor_decision_timeout", 1],
  ] as const)(
    "settles %s model output without child or capability action",
    async (failure, reason, attempts) => {
      const ledger = await createLedger("auditor-invalid-request");
      await settleRootCapability(ledger, "bounded evidence");
      const callerCall = requireActiveCall(ledger.current());
      const { request, invoke } = createFailingAdvisoryRequest(
        "auditor-invalid-request",
        AUDITOR_DECISION_MODEL_STEP,
        failure,
      );

      await expect(
        EXECUTION_AGENT_ROLE_EXECUTORS.invokeChild({
          requestId: "auditor-invalid-request",
          context: request,
          callerCall,
          ledger,
          expectedHead: ledger.current(),
          roleId: "reviewer",
          objective: encodeExecutionAgentAuditObjective([
            EXECUTION_AGENT_ROOT_AUDIT_CRITERION_ID,
          ]),
          turnCount: 0,
        }),
      ).resolves.toMatchObject({
        execution: {
          kind: "terminal",
          outcome: "failed",
          summary: expect.stringContaining(
            JSON.stringify({ reason }).slice(1, -1),
          ),
        },
      });
      expect(invoke).toHaveBeenCalledTimes(attempts);
      expect(invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(
        Array(attempts).fill(AUDITOR_DECISION_MODEL_STEP),
      );
      expect(ledger.current().state.activeCallId).toBe(callerCall.callId);
      expect(ledger.current().state.results).toMatchObject([
        { roleId: "reviewer", outcome: "failed" },
      ]);
    },
  );
});
