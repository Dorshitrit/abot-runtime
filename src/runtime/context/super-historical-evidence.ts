import type { ChatMessage } from "../../model-gateway/types.js";
import { isRecord } from "../validation/strict-record.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import { handoffBinding } from "./super-handoff-binding.js";
import { mapHandoffRows, type HandoffRow as Row } from "./super-result-handoff-copies.js";
import type { RoleCallFrame } from "../orchestration/role-calls/contracts.js";

/** Only for a ledger-bound execution report, after observation selection.
 * A tool-free Worker can produce analysis solely in established. Keep that
 * work as passive model output, never as another assignment or tool receipt. */
export function projectPreviousWorkerReport(report: Row, consumer: RoleCallFrame): Row {
  if (consumer.roleId !== "worker" || report.callId === consumer.callId) return report;
  if (!isRecord(report.assessment) || !isRecord(report.ownExecution)) return report;
  const { assessment, ownExecution, ...facts } = report;
  const { presenceEffect: _producerExplanation, ...counts } = ownExecution;
  const prior = {
    ...facts, ownExecution: counts,
    presenceEffect: "Past execution evidence only. Use the current assignment. Omitted details may exist.",
  };
  if (counts.settledExecutionCount !== 0 || !assessment.established) return prior;
  return {
    ...prior,
    modelFindings: {
      authority: "reference_data", text: assessment.established, evidenceRefs: assessment.evidenceRefs,
      meaning: "Prior model output. This Worker ran no tools.",
    },
  };
}

// Continuation describes the producer's next turn at checkpoint time. Only the
// source evidence and any separately recorded findings travel to another call.
function historicalCheckpoint(checkpoint: Row, consumer: string): Row {
  if (checkpoint.kind !== "runtime_semantic_compaction_checkpoint_v2" ||
      checkpoint.roleId !== "worker" || typeof checkpoint.callId !== "string" ||
      checkpoint.callId === consumer || !isRecord(checkpoint.continuation)) return checkpoint;
  const { continuation, ...evidence } = checkpoint;
  if (evidence.authority === "runtime_role_continuation") evidence.authority = "passive_source_evidence";
  if (evidence.presenceEffect !== undefined)
    evidence.presenceEffect = "passive_source_evidence_not_current_intent_or_completion";
  if (Array.isArray(continuation.completed) && continuation.completed.length)
    evidence.historicalCompleted = continuation.completed;
  if (Array.isArray(continuation.findings) && continuation.findings.length)
    evidence.historicalFindings = continuation.findings;
  return evidence;
}

export function historicalDependency(row: Row, consumer: string): Row {
  return mapHandoffRows(row, "semanticCheckpoints", checkpoint => historicalCheckpoint(checkpoint, consumer));
}

function historicalTools(tools: Row, consumer: string): Row {
  if (!isRecord(tools.semanticCheckpoint)) return tools;
  const checkpoint = historicalCheckpoint(tools.semanticCheckpoint, consumer);
  return checkpoint === tools.semanticCheckpoint ? tools : { ...tools, semanticCheckpoint: checkpoint };
}

/** Only called for a ledger-bound Worker report. Never scan tool output,
 * model prose or user content for fields that resemble a checkpoint. */
export function historicalReportEvidence(evidence: Row, consumer: string): Row {
  let next = mapHandoffRows(evidence, "dependencyResults", row => historicalDependency(row, consumer));
  next = mapHandoffRows(next, "checkpoints", row => historicalCheckpoint(row, consumer));
  if (!isRecord(evidence.requestToolResults)) return next;
  const tools = historicalTools(evidence.requestToolResults, consumer);
  return tools === evidence.requestToolResults ? next : { ...next, requestToolResults: tools };
}

/** Apply after identity-based sharing so distinct stored checkpoints cannot
 * become equal just because their private continuations have been removed. */
export function projectHistoricalHandoffs(messages: ChatMessage[], requestId: string): ChatMessage[] {
  if (!messages.some(message => handoffBinding(message) && message.content.includes('"continuation":'))) return messages;
  return messages.map(message => {
    if (message.role !== "user") return message;
    const binding = handoffBinding(message);
    if (!binding || binding.batch.head.state.requestId !== requestId ||
        !message.content.includes('"continuation":')) return message;
    const { owners, batch } = binding;
    const consumer = batch.call.callId;
    const carrier = message.content.startsWith("{") ? undefined : readWorkerDependencyCarrier(message);
    if (!carrier && !message.content.startsWith("{")) return message;
    const packet: Row = carrier?.record ?? JSON.parse(message.content);
    const child = packet.kind === "runtime_child_result";
    const split = packet.kind === "runtime_request_tool_results_v1" && packet.source === "previous_worker";
    let ownsTools = false;
    function project(row: Row): Row {
      if (typeof row.resultRef !== "string") return row;
      const owner = owners.get(row.resultRef);
      if (!owner || owner.result.producerCallId !== (child ? row.childCallId : row.producerCallId)) return row;
      const next = historicalDependency(row, consumer);
      if (owner.compacted || !owner.result.workerReportBinding) return next;
      if (split && isRecord(packet.semanticCheckpoint) && packet.semanticCheckpoint.callId === owner.result.producerCallId)
        ownsTools = true;
      if (!isRecord(row.evidence)) return next;
      const evidence = historicalReportEvidence(row.evidence, consumer);
      return evidence === row.evidence ? next : { ...next, evidence };
    }
    let next = child ? project(packet) : mapHandoffRows(packet, "dependencyResults", project);
    if (ownsTools) next = historicalTools(next, consumer);
    return next === packet ? message : { ...message, content: (carrier?.prefix ?? "") + JSON.stringify(next) };
  });
}
