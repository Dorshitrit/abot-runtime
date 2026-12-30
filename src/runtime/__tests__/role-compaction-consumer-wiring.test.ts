import { afterEach, expect, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import type {
  ChatMessage,
  ModelGatewayPolicyConfig,
} from "../../model-gateway/types.js";
import * as compaction from "../context/model-step-compaction.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import type { ModelGatewayClient } from "../ports.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { projectStoredCompletedRoleChild } from "../orchestration/role-calls/index.js";
import { runPlannerGraph } from "../steps/planner-graph/run.js";
import { runSupervisorAuthoredResponse } from "../steps/supervisor-response/run.js";
import {
  createRootCompactionFixture,
} from "./support/root-compaction-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { isSemanticCheckpointMeasurement } from "./support/semantic-compaction-replacement-fixture.js";

const modelPolicy: ModelGatewayPolicyConfig = {
  providers: { openai: { type: "openai" } },
  profiles: {
    large: {
      provider: "openai",
      model: "large-model",
      contextWindowTokens: 120_000,
    },
    small: {
      provider: "openai",
      model: "small-model",
      contextWindowTokens: 32_000,
    },
  },
  defaults: {
    profileId: "large",
    steps: {
      "supervisor.decision": "small",
      "supervisor.response": "large",
      "planner.decision": "large",
      "planner.graph": "small",
    },
  },
};

afterEach(() => vi.restoreAllMocks());

test("real planner graph runner binds compaction to graph rather than the first allowed step", async () => {
  const fixture = await createRootCompactionFixture("execution-agent-v1", {
    noActiveEvidence: true,
  });
  const opened = await fixture.ledger.apply({
    expectedHead: fixture.head,
    command: {
      authority: "active_role",
      type: "open_child",
      callerCallId: fixture.call.callId,
      roleId: "planner",
      objective: "Plan the bounded report.",
    },
  });
  if (!opened.ok) throw new Error(opened.code);
  const call = fixture.ledger
    .current()
    .state.calls.find((entry) => entry.roleId === "planner")!;
  const controller = vi.spyOn(
    compaction,
    "createModelStepCompactionController",
  );
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async () => ({
    text: JSON.stringify({
      decision: { action: "decline", reason: "Direct response is sufficient." },
    }),
    meta: {},
  }));
  const request = deriveTestRequestExecutionScope(fixture.request, {
    modelPolicy,
    historyMessages: [],
    sessionMemory: undefined,
    modelGatewayClient: { invoke, invokeRaw: vi.fn() },
    runnerConfig: {
      ...fixture.request.runnerConfig,
      steps: {
        ...fixture.request.runnerConfig.steps,
        "planner.graph": { timeoutMs: 20_000 },
      },
    },
  });
  expect(
    await runPlannerGraph(request, call, fixture.ledger.current()),
  ).toMatchObject({
    outcome: "decline",
  });
  expect(controller.mock.calls[0]![1]).toMatchObject({
    consumer: "planner.graph",
    allowedConsumers: ["planner.decision", "planner.graph"],
  });
  expect(invoke.mock.calls[0]![0].modelStep).toBe("planner.graph");
});

const decisionCapacity = 32_000 - 4_096 - 1_200;
test.each([
  { checkpointTokens: 9_000, accepted: true },
  { checkpointTokens: 10_000, accepted: true },
  { checkpointTokens: decisionCapacity, accepted: true },
  { checkpointTokens: decisionCapacity + 1, accepted: false },
])(
  "SUPER response respects its smaller decision consumer: $checkpointTokens tokens",
  async ({ checkpointTokens, accepted }) => {
    const fixture = await createRootCompactionFixture("supervisor-worker-v1", {
      response: true,
    });
    const measuredConsumers: string[] = [];
    const countInputTokens = vi.fn<
      NonNullable<ModelGatewayClient["countInputTokens"]>
    >(async (input) => {
      const invocation = resolveModelInvocation(input);
      const checkpoint = isSemanticCheckpointMeasurement(input.messages);
      let inputTokens = 1_000;
      if (checkpoint) {
        measuredConsumers.push(input.modelStep!);
        const payload = JSON.parse(
          (input.messages as readonly ChatMessage[])[0]!.content,
        );
        const hasAuthoredDigests = payload.coveredSources.some(
          (source: { digest: string }) => source.digest.length > 0,
        );
        inputTokens = hasAuthoredDigests ? checkpointTokens : 1_000;
      } else if (input.modelStep === "supervisor.response") {
        inputTokens = JSON.stringify(input.messages).includes(
          "runtime_semantic_compaction_checkpoint_v2",
        )
          ? checkpointTokens + 1_000
          : 120_000;
      }
      return {
        inputTokens,
        profileId: invocation.profile.id,
        provider: invocation.profile.provider,
        model: invocation.model,
        contextWindowTokens: invocation.profile.contextWindowTokens,
        source: "provider_input_token_count",
      };
    });
    const configuration = projectSuperCompactionConfiguration(
      {
        runnerConfig: fixture.request.runnerConfig,
        modelPolicy,
      },
      fixture.request.executionPolicy.authority,
    );
    const request = deriveTestRequestExecutionScope(fixture.request, {
      ...configuration,
      historyMessages: [],
      sessionMemory: undefined,
      modelGatewayClient: {
        ...fixture.request.modelGatewayClient,
        invoke: fixture.invoke,
        countInputTokens,
      },
    });
    const child = projectStoredCompletedRoleChild(
      fixture.head.state,
      {
        callerCallId: fixture.call.callId,
        childCallId: fixture.call.childCallIds[0]!,
      },
      fixture.head.policy,
    );
    const response = runSupervisorAuthoredResponse(request, {
      resume: {
        callerCallId: fixture.call.callId,
        invocationAttempt: fixture.call.activationCount,
        returnedChildCallId: child.childCallId,
        returnedResultRef: child.resultRef,
        completedChildren: [child],
      },
      call: {
        rootCallId: fixture.call.callId,
        callId: fixture.call.callId,
        parentCallId: null,
        depth: 0,
        invocationAttempt: fixture.call.activationCount,
      },
      toolResults: projectRequestToolResults({
        ledger: fixture.ledger,
        head: fixture.head,
        callId: fixture.call.callId,
        modelStep: "supervisor.response",
      }),
    });
    if (accepted) {
      await expect(response).resolves.toMatchObject({
        finalResponse: "The source observation is available.",
      });
      expect(fixture.rootInputs).toHaveLength(1);
      expect(JSON.stringify(fixture.rootInputs[0])).toContain(
        "runtime_semantic_compaction_checkpoint_v2",
      );
      expect(
        fixture.request.contextCompactionStore!.snapshot!().checkpoints,
      ).toHaveLength(1);
    } else {
      await expect(response).rejects.toThrow(
        "context_compaction_checkpoint_tokens_exceeded",
      );
      expect(fixture.rootInputs).toHaveLength(0);
      expect(
        fixture.request.contextCompactionStore!.snapshot!().checkpoints,
      ).toHaveLength(0);
    }
    expect(measuredConsumers).toEqual([
      "supervisor.response",
      "supervisor.decision",
      "supervisor.response",
      "supervisor.decision",
      ...(accepted ? [] : ["supervisor.response", "supervisor.decision"]),
    ]);
    const calledSteps = fixture.invoke.mock.calls.map(([input]) => input.modelStep);
    expect(calledSteps.filter((step) => step?.startsWith("super.compact.")))
      .toEqual(["super.compact.whole_source"]);
    expect(calledSteps).not.toContain("context.compact");
  },
);
