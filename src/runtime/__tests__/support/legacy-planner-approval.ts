import type { RequestApprovalContinuation } from "../../request/approval-continuation.js";

// Captured before retiring the delegated SUPER Planner. Keep the original policy,
// frame identities and admitted operation independent of the current registry.
export const legacyPlannerApproval: RequestApprovalContinuation = {
  kind: "request_approval_continuation_v1",
  ledger: {
    kind: "role_call_checkpoint_v1",
    revision: 4,
    state: {
      contractVersion: 18,
      requestId: "runner-approval",
      phase: "running",
      rootCallId: "call-1",
      activeCallId: "call-3",
      callSequence: 3,
      resultSequence: 0,
      capabilityExecutionSequence: 1,
      calls: [
        {
          callId: "call-1",
          parentCallId: null,
          roleId: "supervisor",
          depth: 0,
          objective: null,
          dependencyResultRefs: [],
          status: "waiting_for_child",
          childCallIds: ["call-2"],
          activationCount: 1,
          resultRef: null,
        },
        {
          callId: "call-2",
          parentCallId: "call-1",
          parentInvocationAttempt: 1,
          roleId: "planner",
          depth: 1,
          objective: "Coordinate the exact original target action.",
          dependencyResultRefs: [],
          status: "waiting_for_child",
          childCallIds: ["call-3"],
          activationCount: 1,
          resultRef: null,
        },
        {
          callId: "call-3",
          parentCallId: "call-2",
          parentInvocationAttempt: 1,
          roleId: "worker",
          depth: 2,
          objective: "Observe the original target and report its outcome.",
          workerCapabilityScope: {
            catalogGroupIds: ["other"],
          },
          workerSteeringVersion: 0,
          dependencyResultRefs: [],
          status: "waiting_for_capability",
          childCallIds: [],
          activationCount: 1,
          resultRef: null,
        },
      ],
      results: [],
      plans: [
        {
          definition: {
            planId: "plan-call-2",
            plannerCallId: "call-2",
            version: 1,
            summary: "Coordinate the exact original target action.",
            items: [
              {
                itemId: "plan-call-2-item-1",
                title: "Observe",
                objective:
                  "Observe the original target and report its outcome.",
                workerCapabilityScope: {
                  catalogGroupIds: ["other"],
                },
              },
            ],
          },
          itemStates: [
            {
              itemId: "plan-call-2-item-1",
              status: "in_progress",
              childCallId: "call-3",
            },
          ],
        },
      ],
      capabilityExecutions: [
        {
          executionId: "capability-execution-1",
          callId: "call-3",
          invocationAttempt: 1,
          capabilityId: "fixture.observe",
          declaredEffect: "observation",
          intent: "Observe the original target.",
          controlsJson: "{}",
          actionFingerprint:
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          status: "running",
          outcome: null,
          outcomeFingerprint: null,
        },
      ],
      memoryRecalls: [],
      operationSupervision: {
        entries: [],
        interventions: [],
      },
      capabilitySelectionSupervision: {
        epoch: null,
        records: [],
      },
      rootResponse: null,
    },
    policy: {
      authority: {
        id: "supervisor-worker-v1",
        version: 3,
        definitionHash:
          "sha256:f4283b1d3f8f86bba0177475d9368137f39eca54d452a06668c844f4173791c5",
        rootContractId: "supervisor",
        availableSubordinateContractIds: ["planner", "worker", "reviewer"],
        capabilityAuthorities: ["root", "worker"],
      },
      limits: {
        maxDepth: 12,
        maxCalls: 48,
        maxCapabilityExecutions: 96,
        maxObjectiveChars: 8192,
        maxResultChars: 8192,
        maxResponseChars: 65536,
      },
    },
  },
  root: {
    acknowledgementPublished: true,
    titlePublished: false,
  },
  callers: [
    {
      callerCall: {
        callId: "call-1",
        parentCallId: null,
        roleId: "supervisor",
        depth: 0,
        objective: null,
        dependencyResultRefs: [],
        status: "active",
        childCallIds: [],
        activationCount: 1,
        resultRef: null,
      },
      childCallId: "call-2",
      turnCount: 1,
    },
    {
      callerCall: {
        callId: "call-2",
        parentCallId: "call-1",
        parentInvocationAttempt: 1,
        roleId: "planner",
        depth: 1,
        objective: "Coordinate the exact original target action.",
        dependencyResultRefs: [],
        status: "active",
        childCallIds: [],
        activationCount: 1,
        resultRef: null,
      },
      childCallId: "call-3",
      turnCount: 1,
      planItemIds: ["plan-call-2-item-1"],
    },
  ],
  preparedGroup: {
    kind: "prepared_approval_group_v1",
    requestId: "runner-approval",
    callId: "call-3",
    invocationAttempt: 1,
    batch: false,
    entries: [
      {
        executionId: "capability-execution-1",
        capabilityId: "fixture.observe",
        declaredEffect: "observation",
        intent: "Observe the original target.",
        controls: {},
        actionFingerprint:
          "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        snapshot: {
          target: "original",
        },
        approvalRequest: {
          requestId: "runner-approval",
          approvalId: "approval-exact",
          call: {
            tool: "fixture.observe",
            params: {
              target: "original",
            },
          },
        },
      },
    ],
    executionFreshnessToken: {
      kind: "worker_steering_v1",
      callId: "call-3",
      version: 0,
    },
  },
};
