import type { ChatMessage } from "../../../model-gateway/types.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionSource } from "../../context/semantic-compaction/contracts.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveExecutionDecisionContextBudget } from "./capability-result-budget.js";
import { createExecutionAgentDecisionFormat } from "./format.js";
import type { ExecutionAgentInput } from "./input.js";
import type { referenceDecision } from "./reference-decision.js";
import { projectRetainedResultOffer } from "./result-range-context.js";
import { projectStableExecutionDecisionFormat } from "./stable-decision-format.js";

/** A checkpoint can be created after the decision was assembled. Measure the
 * catalog and its actions together, without committing a candidate checkpoint. */
export function createCompactedResultLookup(
  request: RequestExecutionScope, head: RoleCallLedgerHead, call: RoleCallFrame, version: number,
  input: ExecutionAgentInput, reference: ReturnType<typeof referenceDecision>,
) {
  if (!request.contextCompactionStore || request.requestId !== head.state.requestId ||
      !head.state.capabilityExecutions.length) return;
  const budget = resolveExecutionDecisionContextBudget(request);
  const issued = new WeakSet<ChatMessage>();
  const expanded = (withReference: boolean) => {
    const contract = { ...(withReference && reference ? reference : input).contract, allowResultRange: true };
    const format = input.stableDecisionWire ? projectStableExecutionDecisionFormat(contract, input.capabilities)
      : createExecutionAgentDecisionFormat(contract);
    return { contract, format };
  };
  const formats = new Map<boolean, ReturnType<typeof expanded>>();
  function decision(withReference: boolean) {
    if (!formats.has(withReference)) formats.set(withReference, expanded(withReference));
    return formats.get(withReference)!;
  }
  let delivered = false;
  return {
    decision,
    variant: input.contract.allowResultRange ? undefined : {
      matches: (messages: readonly ChatMessage[]) => messages.some(message => issued.has(message)),
      format: (withReference: boolean) => decision(withReference).format,
      onDelivery(included: boolean) { delivered = included; },
      wasDelivered: () => delivered,
    },
    project(messages: readonly ChatMessage[], checkpoint: SemanticCompactionCheckpoint,
      sources: ReadonlyMap<string, SemanticCompactionSource>) {
      const covered = new Set<string>();
      for (const row of checkpoint.sourceDigests) {
        if (!row.sourceRef.startsWith("tool-result:") ||
            sources.get(row.sourceRef)?.sourceFingerprint !== row.sourceFingerprint) continue;
        covered.add(row.sourceRef.slice("tool-result:".length));
      }
      if (!covered.size) return;
      const offer = projectRetainedResultOffer(request, head, call, version, budget, "decision", { ids: covered, checkpoint });
      if (!offer?.mayRead) return;
      const existing = messages.findIndex(row => row === input.resultRangeMessage || issued.has(row));
      if (existing >= 0 && messages[existing]!.content === offer.message.content)
        return { messages, searchable: offer.searchable };
      const updated = [...messages];
      issued.add(offer.message);
      if (existing >= 0) updated[existing] = offer.message;
      else updated.splice(updated.indexOf(input.referenceAnchor) + 1, 0, offer.message);
      return { messages: updated, searchable: offer.searchable };
    },
  };
}
