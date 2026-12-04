import type { ExecutionChildContinuation } from "./child-continuation.js";
import {
  allocateExecutionResultWindow,
  groupExecutionsByDecision,
  type ExecutionResultBudget,
} from "./capability-result-budget.js";
import {
  buildExecutionCapabilityResultMessage,
  EXECUTION_CAPABILITY_TOOL_NAME,
} from "./capability-result-context.js";
export {
  EXECUTION_CAPABILITY_RESULT_MESSAGE_KIND,
  EXECUTION_CAPABILITY_TOOL_NAME,
} from "./capability-result-context.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { MemoryRecallContinuation } from "../../long-term-memory/recall-continuation.js";
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
  RoleCapabilityExecution,
} from "../../orchestration/role-calls/index.js";
import { projectImmediateRoleOperationSupervisionNotices } from "../../orchestration/role-calls/index.js";
import { projectImmediateCapabilityReconsideration } from "./reconsideration-context.js";
import { projectAuditorInputState } from "../auditor-decision/audit-input-state.js";
import { projectExecutionWorkPlanContext } from "./work-plan-sources.js";
import type {
  CapabilityDescriptor,
} from "../../orchestration/capability-adapters/index.js";

export const EXECUTION_STATE_MESSAGE_KIND =
  "runtime_execution_state_v1" as const;
export const EXECUTION_CAPABILITY_CATALOG_MESSAGE_KIND =
  "runtime_execution_capability_catalog_v1" as const;
export {
  EXECUTION_CAPABILITY_GROUP_CATALOG_HEADER,
  buildExecutionCapabilityGroupCatalogMessage,
} from "./plugin-catalog.js";
export const EXECUTION_AGENT_ACTION_MESSAGE_KIND =
  "runtime_execution_agent_action_v1" as const;
export { EXECUTION_CAPABILITY_RECONSIDERATION_MESSAGE_KIND } from "./reconsideration-context.js";

type ExecutionStateNoticeProjection = Readonly<{
  includeCapabilitySelectionReconsideration: boolean;
  includeOperationSupervision: boolean;
  capabilityEvidenceLane: "native" | "selected";
}>;

const NON_DECISION_NOTICE_PROJECTION: ExecutionStateNoticeProjection =
  Object.freeze({
    includeCapabilitySelectionReconsideration: false,
    includeOperationSupervision: false,
    capabilityEvidenceLane: "native",
  });

const DECISION_NOTICE_PROJECTION: ExecutionStateNoticeProjection =
  Object.freeze({
    includeCapabilitySelectionReconsideration: true,
    includeOperationSupervision: true,
    capabilityEvidenceLane: "native",
  });

export function buildExecutionStateMessage(
  head: RoleCallLedgerHead,
  call: RoleCallFrame = requireActiveRootCall(head),
): ChatMessage {
  return buildExecutionStateMessageForConsumer(
    head,
    call,
    NON_DECISION_NOTICE_PROJECTION,
  );
}

export function buildExecutionDecisionStateMessage(
  head: RoleCallLedgerHead,
  call: RoleCallFrame = requireActiveRootCall(head),
  steeringVersion?: number,
  eligibleControlsEvidenceExecutionIds?: readonly string[],
  nativeChildResultRefs: readonly string[] = [],
): ChatMessage {
  return buildExecutionStateMessageForConsumer(
    head,
    call,
    DECISION_NOTICE_PROJECTION,
    steeringVersion,
    eligibleControlsEvidenceExecutionIds,
    nativeChildResultRefs,
  );
}

export function buildExecutionRefinementStateMessage(
  head: RoleCallLedgerHead,
  call: RoleCallFrame = requireActiveRootCall(head),
): ChatMessage {
  return buildExecutionStateMessageForConsumer(head, call, {
    ...NON_DECISION_NOTICE_PROJECTION,
    capabilityEvidenceLane: "selected",
  });
}

export function buildExecutionResponseStateMessage(
  head: RoleCallLedgerHead,
  call: RoleCallFrame = requireActiveRootCall(head),
  nativeChildResultRefs: readonly string[] = [],
): ChatMessage {
  return buildExecutionStateMessageForConsumer(
    head, call, NON_DECISION_NOTICE_PROJECTION, undefined, undefined, nativeChildResultRefs,
  );
}

function buildExecutionStateMessageForConsumer(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  projection: ExecutionStateNoticeProjection,
  steeringVersion?: number,
  eligibleControlsEvidenceExecutionIds?: readonly string[],
  nativeChildResultRefs: readonly string[] = [],
): ChatMessage {
  assertExecutionRoot(head, call);
  const immediateReconsideration =
    projection.includeCapabilitySelectionReconsideration
      ? projectImmediateCapabilityReconsideration(head, call, steeringVersion)
      : undefined;
  const operationSupervision = projection.includeOperationSupervision
    ? projectImmediateRoleOperationSupervisionNotices(head, call)
    : Object.freeze([]);
  return Object.freeze({
    role: "user" as const,
    content: JSON.stringify({
      kind: EXECUTION_STATE_MESSAGE_KIND,
      authority: "runtime_state",
      stateRevision: head.revision,
      callId: call.callId,
      activationCount: call.activationCount,
      ...(steeringVersion !== undefined
        ? { workPlan: projectExecutionWorkPlanContext(head, call) }
        : {}),
      ...(eligibleControlsEvidenceExecutionIds !== undefined
        ? { eligibleControlsEvidenceExecutionIds }
        : {}),
      workingDirectory: call.workingDirectory ?? null,
      activeCapabilityScope: call.workerCapabilityScope ?? null,
      ...(steeringVersion !== undefined
        ? {
            auditAvailability: projectAuditorInputState(
              head,
              call.callId,
              steeringVersion,
            ),
          }
        : {}),
      settledCapabilityExecutionCount: head.state.capabilityExecutions.filter(
        (execution) =>
          execution.callId === call.callId && execution.status === "settled",
      ).length,
      completedSubordinateResults: head.state.results
        .filter((result) => {
          const producer = head.state.calls.find(
            (candidate) => candidate.callId === result.producerCallId,
          );
          return producer?.parentCallId === call.callId;
        })
        .map(({ resultRef, roleId, outcome, summary }) => {
          if (hasNativeChildResultProjection(resultRef, nativeChildResultRefs)) {
            return { resultRef, roleId, outcome, evidenceLane: "chronological_native_role_result" };
          }
          return { resultRef, roleId, outcome, summary };
        }),
      ...(immediateReconsideration
        ? {
            capabilitySelectionReconsideration: immediateReconsideration,
          }
        : {}),
      ...(operationSupervision.length > 0 ? { operationSupervision } : {}),
      omissionSemantics: {
        capabilityResults:
          projection.capabilityEvidenceLane === "selected"
            ? "Only evidence explicitly selected for the frozen Controls assignment is supplied in the canonical runtime_request_tool_results_v1 reference lane. Omitted executions add no assignment or result evidence."
            : "Accepted capability actions, canonical runtime outcomes and effects, and exact adapter results are supplied only in the chronological native tool lane after the current request.",
        ...(eligibleControlsEvidenceExecutionIds !== undefined
          ? {
              controlsEvidenceSelection:
                "eligibleControlsEvidenceExecutionIds lists settled executions owned by this exact request and root call that may be selected for remaining-controls evidence. Eligibility alone adds no intent, pending work, authorization or completion evidence.",
            }
          : {}),
        subordinateResults: hasChronologicalChildResults(nativeChildResultRefs)
          ? "A listed subordinate result is passive evidence and never selects the next action. Entries marked chronological_native_role_result carry their exact result only in the linked runtime_role call/result lane; other entries retain their original summary."
          : "A listed subordinate result is passive evidence and never selects the next action.",
        ...(projection.includeCapabilitySelectionReconsideration
          ? {
              capabilitySelectionReconsideration:
                "When present, it records only that controls refinement for the exact prior selection exhausted structured-output validation before execution. Its optional supervision field is passive mechanical repetition metadata, not a semantic judgment or requirement to execute; the receipt selects no replacement and establishes no result.",
            }
          : {}),
        ...(projection.includeOperationSupervision
          ? {
              operationSupervision:
                "When present, it reports bounded mechanical repetition notices created for this activation only. A notice is neither user intent nor a capability result and does not select the next action.",
            }
          : {}),
      },
    }),
  });
}

export function buildExecutionCapabilityCatalogMessage(
  capabilities: readonly CapabilityDescriptor[],
  loadableCapabilities: readonly CapabilityDescriptor[] = [],
): ChatMessage {
  return Object.freeze({
    role: "user" as const,
    content: JSON.stringify({
      kind: EXECUTION_CAPABILITY_CATALOG_MESSAGE_KIND,
      authority: "runtime_registry",
      capabilities: capabilities.map(projectCapabilityCatalogEntry),
      ...(loadableCapabilities.length > 0 ? {
        loadable: {
          purpose: "authorized_capabilities_whose_full_detail_is_not_loaded",
          eligibility: "invocable_only_after_load_capabilities",
          presenceEffect: "no_user_intent_pending_work_or_completion_evidence",
          capabilities: loadableCapabilities.map(projectCapabilityCatalogEntry),
        },
      } : {}),
    }),
  });
}

function projectCapabilityCatalogEntry(capability: CapabilityDescriptor) {
  return { capabilityId: capability.capabilityId, summary: capability.summary, effect: capability.effect };
}

function hasChronologicalChildResults(nativeChildResultRefs: readonly string[]): boolean {
  return nativeChildResultRefs.length > 0;
}

function hasNativeChildResultProjection(resultRef: string, nativeChildResultRefs: readonly string[]): boolean {
  return nativeChildResultRefs.includes(resultRef);
}

/**
 * Reconstructs accepted invocations and settled results without semantic
 * interpretation. Each batch becomes one assistant call group followed by its
 * linked tool results in ledger order.
 */
export function buildExecutionContinuationMessages(
  head: RoleCallLedgerHead,
  call: RoleCallFrame = requireActiveRootCall(head),
  memoryRecalls: readonly MemoryRecallContinuation[] = [],
  childContinuations: readonly ExecutionChildContinuation[] = [],
  resultBudget?: ExecutionResultBudget,
): readonly ChatMessage[] {
  return buildExecutionContinuation(head, call, memoryRecalls, childContinuations, resultBudget).messages;
}

/** Keep the final ledger group intact for consumers that place current evidence at the tail. */
export function buildExecutionContinuation(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  memoryRecalls: readonly MemoryRecallContinuation[],
  childContinuations: readonly ExecutionChildContinuation[],
  resultBudget?: ExecutionResultBudget,
): Readonly<{ messages: readonly ChatMessage[]; latestGroup: readonly ChatMessage[] }> {
  assertExecutionRoot(head, call);
  const executions = head.state.capabilityExecutions.filter(
    (execution) => execution.callId === call.callId,
  );
  if (executions.some((execution) => execution.status !== "settled")) {
    throw new Error("execution_agent_continuation_unsettled");
  }
  const continuations = [
    ...groupExecutionsByDecision(executions).map((group) => ({
      invocationAttempt: group[0]!.invocationAttempt,
      messages: [
        buildAcceptedActionMessage(group),
        ...buildBatchResultMessages(head, group, resultBudget),
      ],
    })),
    ...memoryRecalls,
    ...childContinuations,
  ];
  continuations.sort(
    (left, right) => left.invocationAttempt - right.invocationAttempt,
  );
  return {
    messages: Object.freeze(continuations.flatMap(({ messages }) => messages)),
    latestGroup: continuations.at(-1)?.messages ?? [],
  };
}

/** Without a budget every result is shown whole, as before the result budget existed. */
function buildBatchResultMessages(
  head: RoleCallLedgerHead,
  batch: readonly RoleCapabilityExecution[],
  resultBudget: ExecutionResultBudget | undefined,
): readonly ChatMessage[] {
  return batch.map((execution) => buildExecutionCapabilityResultMessage(
    head, execution, "model",
    resultBudget ? allocateExecutionResultWindow(execution, resultBudget) : undefined,
  ));
}

function buildAcceptedActionMessage(
  executions: readonly RoleCapabilityExecution[],
): ChatMessage {
  const invocationAttempt = executions[0]!.invocationAttempt;
  const action =
    executions.length === 1 ? "invoke_capability" : "invoke_capabilities";
  return Object.freeze({
    role: "assistant" as const,
    content: "",
    toolCalls: Object.freeze(
      executions.map((execution, invocationIndex) =>
        Object.freeze({
          callId: execution.executionId,
          name: EXECUTION_CAPABILITY_TOOL_NAME,
          arguments: JSON.stringify({
            kind: EXECUTION_AGENT_ACTION_MESSAGE_KIND,
            authority: "accepted_execution_agent_action",
            invocationAttempt,
            invocationIndex,
            invocationCount: executions.length,
            action,
            invocation: {
              executionId: execution.executionId,
              capabilityId: execution.capabilityId,
              controls: readAcceptedControls(execution),
              declaredEffect: execution.declaredEffect,
            },
          }),
        }),
      ),
    ),
  });
}

function readAcceptedControls(
  execution: RoleCapabilityExecution,
): Readonly<Record<string, unknown>> {
  const controlsJson = (
    execution as RoleCapabilityExecution & { controlsJson?: unknown }
  ).controlsJson;
  if (typeof controlsJson !== "string") {
    throw new Error("execution_agent_continuation_controls_missing");
  }
  const decoded = JSON.parse(controlsJson) as unknown;
  if (
    decoded === null ||
    typeof decoded !== "object" ||
    Array.isArray(decoded)
  ) {
    throw new Error("execution_agent_continuation_controls_invalid");
  }
  return decoded as Readonly<Record<string, unknown>>;
}

function requireActiveRootCall(head: RoleCallLedgerHead): RoleCallFrame {
  const call = head.state.calls.find(
    (candidate) => candidate.callId === head.state.rootCallId,
  );
  if (!call) throw new Error("execution_agent_root_call_missing");
  return call;
}

function assertExecutionRoot(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): void {
  if (
    head.state.phase !== "running" ||
    call.callId !== head.state.rootCallId ||
    call.callId !== head.state.activeCallId ||
    call.parentCallId !== null ||
    call.status !== "active"
  ) {
    throw new Error("execution_agent_state_not_runnable");
  }
}
