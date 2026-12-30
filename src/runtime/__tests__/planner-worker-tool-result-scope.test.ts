import { describe, expect, test, vi } from "vitest";

import {
  captureRoleCallLedgerCheckpoint,
  restoreRoleCallLedgerCheckpoint,
} from "../orchestration/role-calls/checkpoint.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import {
  createWorkerDecisionModelPolicy,
  createWorkerDecisionRunnerConfig,
} from "./support/worker-decision-model-fixture.js";
import { MODEL_STEPS } from "../../shared/model-steps.js";
import {
  buildCompactedRequestToolResultsMessage,
  buildRequestToolResultsMessage,
  projectRequestToolResults,
} from "../context/request-tool-results.js";
import { isRequestToolResultsMessageBoundToView } from "../context/request-tool-results-message-binding.js";
import {
  createSemanticCompactionSha256Fingerprint,
  SEMANTIC_COMPACTION_CONTEXT_LANE,
  type SemanticCompactionCheckpoint,
} from "../context/semantic-compaction/index.js";
import {
  createRoleCallLedger,
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  ROLE_CALL_RESPONSE_MAX_LENGTH,
  ROLE_CALL_RESULT_MAX_LENGTH,
  type RoleCallLedger,
  type RoleCallLedgerHead,
} from "../orchestration/role-calls/index.js";
import {
  createWorkerCapabilityBinding,
  projectWorkerCapabilityAssignmentProvenance,
  projectWorkerPayloadRequestSourceProjection,
  EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA,
  workerCapabilityContextCompactionScopeId,
  WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
  type WorkerCapabilityAdapter,
  type WorkerCapabilityPayloadSourceProvenance,
} from "../orchestration/worker-capabilities/index.js";

describe("Planner-owned Worker tool-result scope", () => {
  test("projects only the bound Worker's executions before model context", async () => {
    const ledger = createLedger();
    await commit(ledger, { authority: "runtime", type: "create_root" });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "planner",
      objective: "Coordinate two bounded items.",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-2",
      roleId: "worker",
      objective: "Establish the first item.",
      plannerPlan: {
        mode: "declare",
        plan: {
          summary: "Establish the first item, then mutate the second item.",
          items: [
            {
              title: "Establish first item",
              objective: "Establish the first item.",
            },
            {
              title: "Mutate second item",
              objective: "Mutate only the second item.",
            },
          ],
        },
        selectedItemIndexes: [0],
      },
    });
    await settleCapability(ledger, {
      callId: "call-3",
      capabilityId: "example.sibling",
      effect: "observation",
      summary: "Sibling evidence must flow only through dependencies.",
    });
    await commit(ledger, {
      authority: "runtime",
      type: "return_child",
      callerCallId: "call-2",
      childCallId: "call-3",
      outcome: "completed",
      summary: "The first item is established.",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-2",
      roleId: "worker",
      objective: "Mutate only the second item.",
      dependencyResultRefs: ["result-1"],
      plannerPlan: { mode: "select", itemIds: ["plan-call-2-item-2"] },
    });
    const call = ledger
      .current()
      .state.calls.find(({ callId }) => callId === "call-4");
    if (!call) throw new Error("Current Worker call missing");
    let provenance: WorkerCapabilityPayloadSourceProvenance | undefined;
    const adapter: WorkerCapabilityAdapter<Readonly<{ marker: string }>> = {
      descriptor: {
        capabilityId: "example.current",
        summary: "Perform the current bounded mutation.",
        effect: "mutation",
        requiresPayloadAuthoringObjective: true,
        controls: EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA,
      },
      prepare: async (input) => {
        provenance = input.assignmentProvenance;
        return Object.freeze({
          actionFingerprint: `sha256:${"a".repeat(64)}`,
          acceptedControls: Object.freeze({}),
          execute: vi.fn(async () => ({
            outcome: "succeeded" as const,
            summary: "The current Worker mutation succeeded.",
          })),
        });
      },
      execute: async () => {
        throw new Error("Prepared execution was bypassed");
      },
    };
    const binding = createWorkerCapabilityBinding({
      requestId: "planner-worker-scope",
      context: Object.freeze({ marker: "current-item" }),
      call,
      ledger,
      adapters: [adapter],
    });
    await binding.execute({
      capabilityId: "example.current",
      intent: "Perform the current bounded mutation.",
      authoringObjective: "Author only the current item payload.",
      controls: Object.freeze({}),
    });
    expect(provenance).toMatchObject({
      kind: "planner_plan_item_v1",
      requestId: "planner-worker-scope",
      workerCallId: "call-4",
      invocationAttempt: 1,
    });

    const view = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-4",
    });

    expect(view.scope).toEqual({ kind: "call", callId: "call-4" });
    expect(view.results.map(({ executionId }) => executionId)).toEqual([
      "capability-execution-2",
    ]);
    expect(
      ledger.current().state.calls.find(({ callId }) => callId === "call-4")
        ?.dependencyResultRefs,
    ).toEqual(["result-1"]);
    const message = JSON.parse(buildRequestToolResultsMessage(view).content);
    expect(message.coverage).toEqual({ kind: "call", callId: "call-4" });
    expect(JSON.stringify(message)).not.toContain("capability-execution-1");

    const compacted = buildCompactedRequestToolResultsMessage(
      view,
      compactionCheckpoint(message.results[0], view.sourceRevision),
    );
    const compactedBody = JSON.parse(compacted.content);
    expect(compactedBody.coverage).toEqual({ kind: "call", callId: "call-4" });
    expect(JSON.stringify(compactedBody)).not.toContain(
      "capability-execution-1",
    );
    expect(isRequestToolResultsMessageBoundToView(compacted, view)).toBe(true);
    expect(
      isRequestToolResultsMessageBoundToView(
        compacted,
        Object.freeze({ ...view }),
      ),
    ).toBe(false);
  });
});

test("Supervisor plan scope survives a parked capability without narrowing ordinary Workers", async () => {
  let ledger = createLedger();
  await commit(ledger, { authority: "runtime", type: "create_root" });
  const worker = {
    authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "worker", workerSteeringVersion: 0,
    workerCapabilityScope: { catalogGroupIds: ["read"] },
    objective: "Read the assigned source.",
  };
  const returned = {
    authority: "runtime", type: "return_child", callerCallId: "call-1",
    outcome: "completed", summary: "The source was read.",
  };
  const prompt = "USER_REQUEST_PRIVATE_TO_DIRECT_WORKER";
  await commit(ledger, worker);
  expect(JSON.stringify(workerInput(ledger, prompt).context.messages)).toContain(prompt);
  await settleCapability(ledger, {
    callId: "call-2", capabilityId: "example.read", effect: "observation", summary: "Prior evidence.",
  });
  await commit(ledger, { ...returned, childCallId: "call-2" });
  await commit(ledger, {
    ...worker, dependencyResultRefs: ["result-1"],
    plannerPlan: {
      mode: "declare", selectedItemIndexes: [0],
      plan: {
        summary: "Read another source.",
        items: [{ title: "Read", objective: worker.objective, workerCapabilityScope: worker.workerCapabilityScope }],
      },
    },
  });
  const planned = workerInput(ledger, prompt);
  expect(JSON.stringify(planned.context.messages)).not.toContain(prompt);
  expect(planned.availableCapabilityIds).toEqual(["example.read"]);
  expect(planned.dependencyResults.map((row) => row.resultRef)).toEqual(["result-1"]);
  expect(planned.resultAuthorSource.requestToolResults).toMatchObject({
    scope: { kind: "call", callId: "call-3" }, results: [],
  });
  const assignment = planned.resultAuthorSource.assignmentProvenance;
  expect(assignment).toMatchObject({
    plannerCallId: "call-1", workerCallId: "call-3", itemId: "plan-call-1-item-1",
  });
  const head = await commit(ledger, {
    authority: "active_role", type: "begin_capability_execution", callId: "call-3", invocationAttempt: 1,
    capabilityId: "example.read", declaredEffect: "observation", intent: worker.objective, controlsJson: "{}",
  });
  ledger = restoreRoleCallLedgerCheckpoint(
    JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(ledger))),
    { requestId: head.state.requestId, policy: head.policy },
  );
  const restored = ledger.current();
  const call = restored.state.calls.find((frame) => frame.callId === "call-3")!;
  const receipt = projectWorkerCapabilityAssignmentProvenance({ head: restored, call });
  expect(receipt?.itemId).toBe(assignment?.itemId);
  expect(projectWorkerPayloadRequestSourceProjection(receipt, call, restored.state.requestId)).toBe("assignment_only");
  expect(() => projectWorkerPayloadRequestSourceProjection(assignment, call, restored.state.requestId)).toThrow();
  await commit(ledger, {
    authority: "runtime", type: "settle_capability_execution", callId: call.callId,
    executionId: "capability-execution-2", outcome: "succeeded", summary: "Current evidence.",
    exactResult: {
      kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed", ok: true,
      payload: { summary: "Current evidence." },
    },
  });
  const resumed = workerInput(ledger, prompt);
  expect(JSON.stringify(resumed.context.messages)).not.toContain(prompt);
  expect(resumed.resultAuthorSource.requestToolResults.results.map((row) => row.executionId))
    .toEqual(["capability-execution-2"]);
  await commit(ledger, { ...returned, childCallId: "call-3" });
  await commit(ledger, { ...worker, dependencyResultRefs: ["result-1", "result-2"] });
  const direct = workerInput(ledger, prompt);
  expect(JSON.stringify(direct.context.messages)).toContain(prompt);
  expect(direct.resultAuthorSource.assignmentProvenance).toBeUndefined();
  expect(direct.resultAuthorSource.requestToolResults.scope).toBeUndefined();
  expect(direct.resultAuthorSource.requestToolResults.results).toHaveLength(2);
});

function workerInput(ledger: RoleCallLedger, prompt: string) {
  const head = ledger.current();
  const requestId = head.state.requestId;
  const call = head.state.calls.find((frame) => frame.callId === head.state.activeCallId)!;
  const binding = createWorkerCapabilityBinding({
    requestId, call, ledger, context: {},
    adapters: (["read", "write"] as const).map((group) => ({
      descriptor: {
        capabilityId: "example." + group,
        summary: "Perform a bounded operation.",
        catalogGroups: [group],
        controls: EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA,
      },
      execute: async () => { throw new Error("Unexpected execution"); },
    })),
  });
  return buildWorkerDecisionInput({
    requestId, prompt, historyMessages: [], agentMode: "reasoning",
    runnerConfig: createWorkerDecisionRunnerConfig(),
    modelPolicy: createWorkerDecisionModelPolicy(32_000, true),
  }, {
    call, capabilitySource: { ledger, head, binding },
    requestToolResults: projectRequestToolResults({
      ledger, head, callId: call.callId, modelStep: MODEL_STEPS.WORKER_DECISION,
    }),
  });
}

function compactionCheckpoint(
  visibleResult: Readonly<Record<string, unknown>>,
  sourceRevision: number,
): SemanticCompactionCheckpoint {
  return Object.freeze({
    kind: "runtime_semantic_compaction_checkpoint_v2",
    scopeId: workerCapabilityContextCompactionScopeId("call-4"),
    requestId: "planner-worker-scope",
    currentRequestFingerprint: createSemanticCompactionSha256Fingerprint(
      "planner worker scope request",
    ),
    roleId: "worker",
    callId: "call-4",
    objectiveFingerprint: createSemanticCompactionSha256Fingerprint(
      "Mutate only the second item.",
    ),
    contextLane: SEMANTIC_COMPACTION_CONTEXT_LANE,
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
    sourceRevision,
    sourceDigests: Object.freeze([
      Object.freeze({
        sourceRef: "capability-execution-2",
        sourceFingerprint: createSemanticCompactionSha256Fingerprint(
          JSON.stringify(visibleResult),
        ),
        digest: "The current Worker mutation succeeded.",
      }),
    ]),
    continuation: Object.freeze({
      completed: Object.freeze(["Applied the current item mutation."]),
      currentState: "The current item mutation is complete.",
      findings: Object.freeze([]),
      evidenceRefs: Object.freeze(["capability-execution-2"]),
      artifacts: Object.freeze([]),
      decisions: Object.freeze([]),
      failedApproaches: Object.freeze([]),
      openWork: Object.freeze([]),
      blockers: Object.freeze([]),
      nextStep: "Return the bound item result.",
    }),
  });
}

function createLedger(): RoleCallLedger {
  return createRoleCallLedger({
    requestId: "planner-worker-scope",
    policy: {
      limits: {
        maxDepth: 4,
        maxCalls: 8,
        maxCapabilityExecutions: 8,
        maxObjectiveChars: ROLE_CALL_OBJECTIVE_MAX_LENGTH,
        maxResultChars: ROLE_CALL_RESULT_MAX_LENGTH,
        maxResponseChars: ROLE_CALL_RESPONSE_MAX_LENGTH,
      },
    },
  });
}

async function settleCapability(
  ledger: RoleCallLedger,
  input: Readonly<{
    callId: string;
    capabilityId: string;
    effect: "observation" | "mutation";
    summary: string;
  }>,
): Promise<void> {
  const runningHead = await commit(ledger, {
    authority: "active_role",
    type: "begin_capability_execution",
    callId: input.callId,
    invocationAttempt: 1,
    capabilityId: input.capabilityId,
    declaredEffect: input.effect,
    intent: input.summary,
    controlsJson: "{}",
  });
  const execution = runningHead.state.capabilityExecutions.find(
    ({ callId, status }) => callId === input.callId && status === "running",
  );
  if (!execution) throw new Error("Running capability execution missing");
  await commit(ledger, {
    authority: "runtime",
    type: "settle_capability_execution",
    callId: input.callId,
    executionId: execution.executionId,
    outcome: "succeeded",
    summary: input.summary,
    exactResult: {
      kind: "generic_capability_result_v1",
      authority: "capability_adapter",
      status: "executed",
      ok: true,
      payload: { summary: input.summary },
    },
  });
}

async function commit(
  ledger: RoleCallLedger,
  command: unknown,
): Promise<RoleCallLedgerHead> {
  const result = await ledger.apply({
    expectedHead: ledger.current(),
    command,
  });
  if (!result.ok) throw new Error(result.code);
  return result.head;
}
