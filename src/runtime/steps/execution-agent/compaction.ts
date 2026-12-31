import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import type { ToolContextReference } from "../../capabilities/tool-availability.js";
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
import { referenceWriteHistory } from "./reference-write-history.js";
import { groupExecutionsByDecision, resolveExecutionDecisionContextBudget, resolveExecutionExcerptBudget } from "./capability-result-budget.js";
import {
  buildExecutionCapabilityResultMessage,
  buildExecutionCapabilityResultSource,
  createExecutionResultSourceInputProjection,
} from "./capability-result-context.js";
import { createDecisionCheckpointProjection } from "./decision-checkpoint-projection.js";
import { createRequestedSourceExcerpts } from "./requested-source-excerpts.js";
import { projectLookupEvidence } from "./result-range-context.js";
import { includeEarlierLookupEvidence } from "./retained-lookup-projection.js";
import { projectInterventionLookup } from "./supervision-lookup.js";
import { createRetainedResponseProjection } from "./retained-response-projection.js";
import { EXECUTION_AGENT_DECISION_MODEL_STEP } from "./contracts.js";
import { generateExecutionFifoSummary, projectDecisionFifoSummary, projectExecutionFifoSummary } from "./fifo-summary.js";
import type { projectRunNotes } from "./run-notes.js";
import type { createCompactedResultLookup } from "./compacted-result-lookup.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";

const EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS = 2_048;

/** Place passive data beside the consumer's own references, outside the reusable history prefix. */
export function executionReference(
  reference: ToolContextReference["optional"],
  after: ChatMessage,
  context?: Pick<ExecutionAgentCompactionOptions, "head" | "call">,
  offer?: { format: ModelGatewayJsonSchemaFormat; project(messages: ChatMessage[]): ChatMessage[] },
) {
  if (!reference) return;
  let delivered = false;
  let latest: readonly ChatMessage[] = [];
  return {
    projectHistory: context && reference.representedWrite && typeof reference.data.kind === "string"
      ? referenceWriteHistory(context.head, context.call.callId, reference.representedWrite, reference.data.kind)
      : undefined,
    variant: offer ? { format: offer.format, project: offer.project, wasDelivered: () => delivered } : undefined,
    requiredProfileId: reference.requiredProfileId,
    after, message: { role: "user" as const, content: JSON.stringify(reference.data) },
    nextStepReserveTokens: EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS,
    onDelivery(included: boolean, messages: readonly ChatMessage[]) {
      delivered = included;
      reference.onDelivery?.(included);
      reference.onCatalogDelivery?.(messages.includes(after));
      // A rejected provider attempt can be retried with a smaller input.
      if (reference.onResultsDelivered) latest = messages;
    },
    confirmResults(head: RoleCallLedgerHead, callId: string) {
      reference.onResultsDelivered?.(id => {
        const execution = head.state.capabilityExecutions.find(entry => entry.callId === callId && entry.executionId === id);
        if (execution?.status !== "settled" || execution.outcome !== "succeeded") return false;
        const message = latest.find(item => item.role === "tool" && item.toolCallId === id);
        return !!message && message.content === buildExecutionCapabilityResultMessage(head, execution, "model").content;
      });
    },
  };
}

type ExecutionAgentCompactionOptions = Readonly<{
  call: RoleCallFrame;
  steeringSnapshot: RequestSteeringSnapshot;
  steeringMessage?: ChatMessage;
  head: RoleCallLedgerHead;
  consumer?: ModelStep;
  retainedIndex?: RetainedResultIndex;
  runNotes?: ReturnType<typeof projectRunNotes>;
  lookup?: ReturnType<typeof createCompactedResultLookup>;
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
  const excerptBudget = resolveExecutionExcerptBudget(request);
  const decision = options.consumer === EXECUTION_AGENT_DECISION_MODEL_STEP
    ? createDecisionCheckpointProjection(options.head.state.requestId, call.callId, resultSourceOverrides, options.retainedIndex,
      options.runNotes ? undefined : createRequestedSourceExcerpts(objective, scopeId, executions, resultSourceOverrides)) : undefined;
  const writer = options.consumer === "execution.response"
    ? createRetainedResponseProjection(request, options.head, options.call, options.steeringSnapshot.version, resultSourceOverrides)
    : undefined;
  const { earlier, latest } = decision
    ? projectLookupEvidence(request, options.head, options.call, options.steeringSnapshot.version, "decision")
    : { earlier: [], latest: undefined };
  const providerView = decision ?? writer;
  // A fresh checkpoint is measured before it is committed. Keep the space it frees
  // available instead of adding optional findings from the previous checkpoint.
  const fresh = new WeakSet<ChatMessage>();
  const controller = createModelStepCompactionController(request, {
    call,
    supportsProjectionRepair: true,
    nextStepReserveTokens: options.consumer === "execution.decision" ? EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS : undefined,
    sourceRevision: options.head.revision,
    resultSourceOverrides,
    bindProviderCheckpoint(message, bound) {
      if (decision && bound !== checkpoint) fresh.add(message);
      providerView?.bindProviderCheckpoint(message, bound);
    },
    projectFixedCheckpointEvidence: decision?.projectFixedCheckpointEvidence,
    allowedConsumers: options.allowedConsumers,
    consumer: options.consumer,
    scopeId,
    projectCheckpointMessages: options.consumer === EXECUTION_AGENT_DECISION_MODEL_STEP
      ? (messages, scope, checkpoint, sources, ...rest) => {
        // A new checkpoint may be created after the decision input was built.
        const lookup = options.lookup?.project(messages, checkpoint, sources);
        const offered = lookup?.messages ?? messages;
        const notes = options.runNotes;
        const indexed = notes ? offered.map(row => notes.owns(row) ? notes.render(checkpoint, lookup?.searchable) : row) : offered;
        const visible = notes?.index(checkpoint, lookup?.searchable) ?? checkpoint;
        return projectDecisionFifoSummary(indexed, scope, visible, sources, ...rest);
      } : projectExecutionFifoSummary,
    projectSourceInput: createExecutionResultSourceInputProjection(options.head, call.callId),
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
  ], options.runNotes?.indexPrevious));
  if (decision && (earlier.length || checkpoint)) {
    const decisionBudget = resolveExecutionDecisionContextBudget(request);
    const { availableInputTokens } = assessRequestMessagesBudget({ messages: [], budget: decisionBudget }).budget;
    return {
      ...controller,
      projectOptionalProviderContext(messages: readonly ChatMessage[]) {
        const view = decision.projectOptionalProviderContext(messages);
        if (messages.some(row => fresh.has(row))) return view;
        const projection = includeEarlierLookupEvidence(messages, earlier, view,
          { availableInputTokens, tokenEstimation: decisionBudget.tokenEstimation }, options.steeringMessage);
        const lookup = checkpoint && projectInterventionLookup(messages, options.head, options.call,
          checkpoint, excerptBudget, latest ? [latest, ...earlier] : earlier);
        if (!lookup) return projection;
        return {
          ...(projection ?? { rowCount: 0, render: () => messages }),
          supplement: { ...lookup, nextStepReserveTokens: EXECUTION_DECISION_NEXT_STEP_RESERVE_TOKENS },
        };
      },
    };
  }
  return providerView ? { ...controller, projectOptionalProviderContext: providerView.projectOptionalProviderContext } : controller;
}
