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
  /** Optional policy for a standalone checkpoint superseded by evidence or an inherited scope. */
  onUncoveredEvidence?: "historical_evidence";
  replacesScopeId?: string;
  projectContinuation?: CheckpointContinuationProjector;
}>;

function useHistoricalEvidence(
  options: CheckpointProjectionOptions, checkpoint: SemanticCompactionCheckpoint, hasUncoveredEvidence: boolean,
) {
  if (options.onUncoveredEvidence !== "historical_evidence") return false;
  // An inherited checkpoint can describe prior observations even without a new receipt.
  // Other consumers that suppress continuation still receive sources only.
  if (options.includeContinuation === false) return options.replacesScopeId === checkpoint.scopeId;
  return hasUncoveredEvidence;
}

export function buildCheckpointMessage(
  checkpoint: SemanticCompactionCheckpoint,
  options: CheckpointProjectionOptions = {},
  hasUncoveredEvidence = false,
): ChatMessage {
  const historical = useHistoricalEvidence(options, checkpoint, hasUncoveredEvidence);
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

/** Budget only the history actually projected. Drop findings before the record of completed work. */
export function planHistoricalEvidence(message: ChatMessage) {
  if (message.role !== "user") return;
  let record: {
    historicalFindings?: readonly string[]; historicalCompleted?: readonly string[];
  } | null;
  try { record = JSON.parse(message.content); } catch { return; }
  if (!record) return;
  const { historicalFindings = [], historicalCompleted = [] } = record;
  if (!Array.isArray(historicalFindings) || !Array.isArray(historicalCompleted)) return;
  const rowCount = historicalCompleted.length + historicalFindings.length;
  if (!rowCount) return;
  return {
    rowCount,
    render(carrier: ChatMessage, admitted: number): ChatMessage {
      if (carrier.role !== "user" || admitted >= rowCount) return carrier;
      const findings = Math.max(0, admitted - historicalCompleted.length);
      return { ...carrier, content: JSON.stringify({
        ...JSON.parse(carrier.content),
        ...(admitted < historicalCompleted.length && { historicalCompleted: historicalCompleted.slice(0, admitted) }),
        ...(historicalFindings.length > 0 && {
          historicalFindings: historicalFindings.slice(0, findings),
          omittedHistoricalFindingCount: historicalFindings.length - findings,
        }),
      }) };
    },
  };
}
