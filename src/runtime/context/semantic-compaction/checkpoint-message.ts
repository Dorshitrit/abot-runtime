import type { ChatMessage } from "../../../model-gateway/types.js";
import type { SemanticCompactionCheckpoint } from "./contracts.js";
import {
  projectCheckpointContinuation,
  type CheckpointContinuationProjector,
} from "./continuation-projection.js";
import { SEMANTIC_COMPACTION_EVIDENCE_SCOPE } from "./evidence-scope.js";

export type CheckpointProjectionOptions = Readonly<{
  recordStandaloneCheckpoint?(message: ChatMessage): void;
  includeContinuation?: boolean;
  /** Optional policy for a standalone checkpoint followed by uncovered evidence. */
  onUncoveredEvidence?: "historical_evidence";
  replacesScopeId?: string;
  projectContinuation?: CheckpointContinuationProjector;
}>;

function useHistoricalEvidence(options: CheckpointProjectionOptions, hasUncoveredEvidence: boolean) {
  if (!hasUncoveredEvidence || options.includeContinuation === false) return false;
  return options.onUncoveredEvidence === "historical_evidence";
}

export function buildCheckpointMessage(
  checkpoint: SemanticCompactionCheckpoint,
  options: CheckpointProjectionOptions = {},
  hasUncoveredEvidence = false,
): ChatMessage {
  const historical = useHistoricalEvidence(options, hasUncoveredEvidence);
  const passive = historical || options.includeContinuation === false;
  return Object.freeze({
    role: "user" as const,
    content: JSON.stringify({
      kind: checkpoint.kind,
      evidenceScope: SEMANTIC_COMPACTION_EVIDENCE_SCOPE,
      authority:
        passive
          ? "passive_source_evidence"
          : "runtime_role_continuation",
      presenceEffect:
        passive
          ? "passive_source_evidence_not_current_intent_or_completion"
          : "passive_continuity_not_user_intent_routing_or_completion",
      scopeId: checkpoint.scopeId,
      roleId: checkpoint.roleId,
      callId: checkpoint.callId,
      sourceRevision: checkpoint.sourceRevision,
      coveredSources: checkpoint.sourceDigests.map(
        ({ sourceRef, sourceFingerprint, digest }) => ({
          sourceRef,
          sourceFingerprint,
          digest,
        }),
      ),
      ...(historical && checkpoint.continuation.completed.length
        ? { historicalCompleted: checkpoint.continuation.completed } : {}),
      ...(historical && checkpoint.continuation.findings.length
        ? { historicalFindings: checkpoint.continuation.findings } : {}),
      ...(passive
        ? {}
        : {
            continuation: projectCheckpointContinuation(
              checkpoint.continuation,
              options.projectContinuation,
            ),
          }),
    }),
  });
}

/** Only for a bound checkpoint message. Count the findings actually projected, never reopen hidden ones. */
export function planHistoricalFindings(message: ChatMessage) {
  if (message.role !== "user") return;
  const { historicalFindings }: { historicalFindings?: readonly string[] } = JSON.parse(message.content);
  if (!historicalFindings?.length) return;
  return {
    rowCount: historicalFindings.length,
    render(carrier: ChatMessage, admitted: number): ChatMessage {
      if (carrier.role !== "user" || admitted >= historicalFindings.length) return carrier;
      return { ...carrier, content: JSON.stringify({
        ...JSON.parse(carrier.content),
        historicalFindings: historicalFindings.slice(0, admitted),
        omittedHistoricalFindingCount: historicalFindings.length - admitted,
      }) };
    },
  };
}
