import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RequestContextProjection } from "../../context/request-context-contracts.js";
import { createSemanticCompactionSha256Fingerprint } from "../../context/semantic-compaction/contracts.js";
import { foldSuperCompactionSource, superFoldedDigestHeader } from "../../context/super-compaction/source-fold.js";
import { hasSuperContextContract } from "../../context/super-context-policy.js";
import type { ModelStepContextCompactionController } from "../../model/context-compaction-contracts.js";
import { withModelAbortSignal } from "../../model/scoped-model-abort.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";

function priorConversation(summary: string): ChatMessage {
  return { role: "system", content: JSON.stringify({
    authority: "prior_conversation", summary,
    purpose: "Context only. If the intended action or its limits are unclear, ask for clarification.",
  }) };
}

/** Entry sees only the last turn. Its summary must never replace the full session checkpoint. */
export function createSupervisorEntryHistory(request: RequestExecutionScope, boundSteeringVersion?: number) {
  let retained: ChatMessage | undefined;
  return (context: RequestContextProjection) => {
    const count = context.selectedHistoryMessageIds.length;
    if (!count || !hasSuperContextContract(request.executionPolicy.authority, "supervisor") ||
      !request.runnerConfig.steps["super.compact.content"])
      return { contextRetention: "exact" as const };
    // Both builders place the turn immediately after the policy. Bind the objects
    // once, before a repair or a steering update can shift their positions.
    const turn = context.messages.slice(1, 1 + count);
    const scopeId = `session:${request.sessionId}:entry`;
    function replace(messages: readonly ChatMessage[], summary: ChatMessage) {
      if (retained && messages.includes(retained))
        return messages.map(m => m === retained ? summary : m);
      const start = messages.indexOf(turn[0]!);
      if (start < 0 || !turn.every((m, i) => m === messages[start + i]))
        throw new Error("supervisor_entry_history_not_found");
      return [...messages.slice(0, start), summary, ...messages.slice(start + count)];
    }
    const controller: ModelStepContextCompactionController = {
      project: messages => [...messages],
      projectForCompaction: messages => retained && messages.includes(turn[0]!) ? replace(messages, retained) : messages,
      getStages: () => [{
        scopeId, compactionScope: "session_history", nextStepReserveTokens: 0,
        async prepare(messages, admission) {
          if (!admission?.measureCheckpointBudget) throw new Error("supervisor_entry_budget_missing");
          // Routing can leave less room than entry. Always fold the original turn.
          const content = JSON.stringify(turn);
          const sourceFingerprint = createSemanticCompactionSha256Fingerprint(content);
          const source = { sourceRef: "preceding-turn", sourceFingerprint, content };
          const header = superFoldedDigestHeader(source);
          const fixed = await admission.measureCheckpointBudget(replace(messages, priorConversation(header)));
          const room = fixed.availableInputTokens - fixed.fixedInputTokens;
          if (room < 2) return { kind: "unavailable", reason: "no_eligible_sources" };
          const { digest } = await foldSuperCompactionSource({
            request: withModelAbortSignal(request, admission?.abortSignal),
            boundSteeringVersion, onProgress: admission?.onProgress,
            authority: "prior_conversation", currentRequest: request.prompt,
            assignment: { purpose: "Keep exact proposals, targets, limits and corrections. Distinguish rejected options." },
            source, maxCharacters: Math.min(room + header.length, content.length), allowTightDigestTarget: true,
          });
          const summary = priorConversation(digest);
          return { kind: "prepared", preparation: {
            scopeId, sourceRevision: sourceFingerprint, coveredSourceCount: 1,
            messages: replace(messages, summary),
            commit() { retained = summary; },
          } };
        },
      }],
    };
    return { contextCompaction: controller };
  };
}
