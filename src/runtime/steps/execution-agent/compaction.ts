import type { ChatMessage } from "../../../model-gateway/types.js";
import { assessRequestMessagesBudget } from "../../context/request-context-budget.js";
import { resolveExecutionEvidenceCheckpoint } from "../../context/execution-compaction-checkpoint-selection.js";
import {
  executionCompactionScopeId,
  projectExecutionCompactionObjective,
} from "../../context/execution-compaction-objective.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import type { ModelStep } from "../../../shared/model-steps.js";
import { createModelStepCompactionController } from "../../context/model-step-compaction.js";
import type { RetainedResultIndex } from "./retained-checkpoint-index.js";
import type {
  RoleCallFrame, RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import { buildMemoryRecallMessagePair } from "../../long-term-memory/recall-continuation.js";
import { projectExecutionChildContinuations } from "./child-continuation.js";
import { buildAcceptedActionMessage } from "./state-context.js";
import { groupExecutionsByDecision, resolveExecutionDecisionContextBudget, resolveExecutionResultBudget } from "./capability-result-budget.js";
import {
  buildExecutionCapabilityResultSource,
  createExecutionResultSourceInputProjection,
} from "./capability-result-context.js";
import { createExecutionOperationInputProjection } from "./operation-input-reference-projection.js";
import { createRequestedSourceExcerpts } from "./requested-source-excerpts.js";
import { projectLookupEvidence } from "./result-range-context.js";
import { includeEarlierLookupEvidence } from "./retained-lookup-projection.js";
import { createRetainedResponseProjection } from "./retained-response-projection.js";
import { EXECUTION_AGENT_DECISION_MODEL_STEP } from "./contracts.js";
import { generateExecutionFifoSummary, projectDecisionFifoSummary, projectExecutionFifoSummary } from "./fifo-summary.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";

const EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS = 2_048;

type ExecutionAgentCompactionOptions = Readonly<{
  call: RoleCallFrame;
  steeringSnapshot: RequestSteeringSnapshot;
  head: RoleCallLedgerHead;
  consumer?: ModelStep;
  retainedIndex?: RetainedResultIndex;
  allowedConsumers: readonly ModelStep[];
  scopeSuffix?: string;
}>;

export function createExecutionAgentCompactionController(
  request: RequestExecutionScope,
  options: ExecutionAgentCompactionOptions,
) {
  const objective = projectExecutionCompactionObjective(
    request.prompt,
    options.steeringSnapshot.updates,
  );
  const call = Object.freeze({ ...options.call, objective });
  const scopeId = executionCompactionScopeId({
    callId: call.callId,
    prompt: request.prompt,
    objective,
    ...(options.scopeSuffix ? { scopeSuffix: options.scopeSuffix } : {}),
  });
  const checkpoint = resolveExecutionEvidenceCheckpoint({
    requestId: request.requestId,
    prompt: request.prompt,
    objective,
    callId: call.callId,
    store: request.contextCompactionStore,
    updates: options.steeringSnapshot.updates,
    allowedConsumers: options.allowedConsumers,
    scopeSuffix: options.scopeSuffix,
    sourceRevision: options.head.revision,
  });
  const executions = options.head.state.capabilityExecutions.filter(execution =>
    execution.callId === call.callId && execution.status === "settled");
  const resultSourceOverrides = executions.map(execution => buildExecutionCapabilityResultSource(options.head, execution));
  const resultBudget = resolveExecutionResultBudget(request);
  const issued = options.consumer === EXECUTION_AGENT_DECISION_MODEL_STEP
    ? createExecutionOperationInputProjection(options.head, call.callId, executions, resultSourceOverrides, options.retainedIndex,
      createRequestedSourceExcerpts(objective, scopeId, executions, resultSourceOverrides, resultBudget)) : undefined;
  const writer = options.consumer === "execution.response"
    ? createRetainedResponseProjection(request, options.head, options.call, options.steeringSnapshot.version, resultSourceOverrides)
    : undefined;
  const earlier = options.consumer === EXECUTION_AGENT_DECISION_MODEL_STEP
    ? projectLookupEvidence(request, options.head, options.call, options.steeringSnapshot.version, "decision").earlier : [];
  const providerView = issued ?? writer;
  const controller = createModelStepCompactionController(request, {
    call,
    supportsProjectionRepair: true,
    nextStepReserveTokens: options.consumer === "execution.decision" ? EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS : undefined,
    sourceRevision: options.head.revision,
    resultSourceOverrides,
    bindProviderCheckpoint: providerView?.bindProviderCheckpoint,
    projectFixedCheckpointEvidence: issued?.projectFixedCheckpointEvidence,
    allowedConsumers: options.allowedConsumers,
    consumer: options.consumer,
    scopeId,
    projectCheckpointMessages: options.consumer === EXECUTION_AGENT_DECISION_MODEL_STEP
      ? projectDecisionFifoSummary : projectExecutionFifoSummary,
    projectSourceInput: createExecutionResultSourceInputProjection(
      options.head, call.callId, resultBudget,
    ),
    ...(checkpoint && checkpoint.scopeId !== scopeId
      ? { inheritedCheckpoint: checkpoint }
      : {}),
  }, params => generateExecutionFifoSummary(params, () => [
    ...groupExecutionsByDecision(executions).map(buildAcceptedActionMessage),
    ...options.head.state.memoryRecalls
      .filter(recall => recall.callId === call.callId && recall.status === "settled")
      .map(recall => buildMemoryRecallMessagePair(recall, "")[0]),
    ...projectExecutionChildContinuations(options.head, options.call)
      .flatMap(child => child.messages.filter(message => message.role === "assistant")),
  ]));
  if (earlier.length) {
    const decisionBudget = resolveExecutionDecisionContextBudget(request);
    const { availableInputTokens } = assessRequestMessagesBudget({ messages: [], budget: decisionBudget }).budget;
    return {
      ...controller,
      projectOptionalProviderContext: (messages: readonly ChatMessage[]) => includeEarlierLookupEvidence(
        messages, earlier, issued?.projectOptionalProviderContext(messages),
        { availableInputTokens, tokenEstimation: decisionBudget.tokenEstimation },
      ),
    };
  }
  return providerView ? { ...controller, projectOptionalProviderContext: providerView.projectOptionalProviderContext } : controller;
}
