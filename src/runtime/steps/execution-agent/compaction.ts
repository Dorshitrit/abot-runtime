import { resolveExecutionEvidenceCheckpoint } from "../../context/execution-compaction-checkpoint-selection.js";
import {
  executionCompactionScopeId,
  projectExecutionCompactionObjective,
} from "../../context/execution-compaction-objective.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import type { ModelStep } from "../../../shared/model-steps.js";
import { createModelStepCompactionController } from "../../context/model-step-compaction.js";
import type {
  RoleCallFrame, RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import { resolveExecutionResultBudget } from "./capability-result-budget.js";
import {
  buildExecutionCapabilityResultSource,
  createExecutionResultSourceInputProjection,
} from "./capability-result-context.js";
import { createExecutionOperationInputProjection } from "./operation-input-reference-projection.js";
import { EXECUTION_AGENT_DECISION_MODEL_STEP } from "./contracts.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";

const EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS = 2_048;

type ExecutionAgentCompactionOptions = Readonly<{
  call: RoleCallFrame;
  steeringSnapshot: RequestSteeringSnapshot;
  head: RoleCallLedgerHead;
  consumer?: ModelStep;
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
  const issued = options.consumer === EXECUTION_AGENT_DECISION_MODEL_STEP
    ? createExecutionOperationInputProjection(options.head, call.callId, executions, resultSourceOverrides) : undefined;
  const controller = createModelStepCompactionController(request, {
    call,
    supportsProjectionRepair: true,
    nextStepReserveTokens: options.consumer === "execution.decision" ? EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS : undefined,
    sourceRevision: options.head.revision,
    resultSourceOverrides,
    bindProviderCheckpoint: issued?.bindProviderCheckpoint,
    projectFixedCheckpointEvidence: issued ? messages => {
      const evidence = issued.projectOptionalProviderContext(messages);
      return evidence ? evidence.render(evidence.rowCount) : messages;
    } : undefined,
    allowedConsumers: options.allowedConsumers,
    consumer: options.consumer,
    scopeId,
    retainedToolCallIds: resolveUnreadResultToolCallIds(options),
    projectSourceInput: createExecutionResultSourceInputProjection(
      options.head, call.callId, resolveExecutionResultBudget(request),
    ),
    ...(checkpoint && checkpoint.scopeId !== scopeId
      ? { inheritedCheckpoint: checkpoint }
      : {}),
  });
  return issued ? { ...controller, projectOptionalProviderContext: issued.projectOptionalProviderContext } : controller;
}

/**
 * The decision reads the results of the previous activation for the first time, so they stay raw
 * while older sources are compacted. Other consumers only author from evidence the agent has read.
 */
function resolveUnreadResultToolCallIds(options: ExecutionAgentCompactionOptions): readonly string[] {
  if (options.consumer !== EXECUTION_AGENT_DECISION_MODEL_STEP) return [];
  const previousActivation = options.call.activationCount - 1;
  return options.head.state.capabilityExecutions
    .filter(function isUnreadResultOfCall(execution) {
      if (execution.callId !== options.call.callId) return false;
      if (execution.status !== "settled") return false;
      return execution.invocationAttempt === previousActivation;
    })
    .map(({ executionId }) => executionId);
}
