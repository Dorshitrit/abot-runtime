import type { ChatMessage } from "../../../model-gateway/types.js";
import { assessRequestMessagesBudget } from "../../context/request-context-budget.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionSource } from "../../context/semantic-compaction/contracts.js";
import type { OptionalProviderContextProjection } from "../../model/context-compaction-contracts.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveExecutionDecisionContextBudget } from "./capability-result-budget.js";
import { bindRetainedCheckpointDigests } from "./retained-checkpoint-index.js";
import { projectLookupEvidence, projectRetainedResultOffer } from "./result-range-context.js";
import { admitLatestLookupToResponse, includeEarlierLookupEvidence } from "./retained-lookup-projection.js";
import { planRetainedResponseSummaries } from "./result-range-manifest.js";

/** The author receives selected findings and grounded summaries admitted to its own invocation. */
export function createRetainedResponseProjection(
  request: RequestExecutionScope, head: RoleCallLedgerHead, call: RoleCallFrame, steeringVersion: number,
  sources: readonly SemanticCompactionSource[],
) {
  const offer = projectRetainedResultOffer(request, head, call, steeringVersion, resolveExecutionDecisionContextBudget(request), "response");
  const manifest = offer?.hidesSources ? offer.message : undefined;
  const { latest, earlier, preferredRefs } = projectLookupEvidence(request, head, call, steeringVersion, "response");
  if (!manifest && !latest) return;
  const responseBudget = resolveModelContextBudget({
    runnerConfig: request.runnerConfig, agentMode: request.agentMode, modelStep: "execution.response",
    modelPreference: request.modelPreference, modelPolicy: request.modelPolicy,
  });
  const { availableInputTokens } = assessRequestMessagesBudget({ messages: [], budget: responseBudget }).budget;
  const budget = { availableInputTokens, tokenEstimation: responseBudget.tokenEstimation };
  const fingerprints = new Map(sources.map(row => [row.sourceRef, row.sourceFingerprint]));
  const bound = new WeakMap<ChatMessage, SemanticCompactionCheckpoint>();
  return {
    bindProviderCheckpoint(message: ChatMessage, checkpoint: SemanticCompactionCheckpoint) {
      if (checkpoint.requestId === request.requestId && checkpoint.callId === call.callId) bound.set(message, checkpoint);
    },
    projectOptionalProviderContext(messages: readonly ChatMessage[]): OptionalProviderContextProjection | undefined {
      const index = messages.findIndex(message => bound.has(message));
      const checkpoint = index >= 0 ? bound.get(messages[index]!) : undefined;
      const evidence = manifest && checkpoint && bindRetainedCheckpointDigests(manifest, checkpoint, fingerprints, messages);
      const summaries = manifest && evidence && planRetainedResponseSummaries(manifest, evidence.digests, preferredRefs, budget);
      const summaryProjection = evidence && summaries ? {
        rowCount: summaries.rowCount,
        render(rows: number) {
          const view = [...messages];
          view[index] = evidence.projectCarrier(messages[index]!);
          view.push(summaries.render(rows));
          return view;
        },
      } : undefined;
      const prior = includeEarlierLookupEvidence(messages, earlier, summaryProjection, budget);
      return admitLatestLookupToResponse(messages, latest, prior);
    },
  };
}
