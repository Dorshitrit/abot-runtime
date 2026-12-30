import type { ChatMessage } from "../../../model-gateway/types.js";
import { MODEL_STEPS } from "../../../shared/model-steps.js";
import type { OperationSupervisionEvidenceEntry } from "../../context/operation-supervision-evidence.js";
import {
  assertOperationSupervisionEvidenceContext,
  readOperationSupervisionEvidenceBinding,
} from "../../context/operation-supervision-evidence-binding.js";
import { isRequestToolResultsMessageBoundToView } from "../../context/request-tool-results-message-binding.js";
import { isRequestToolResultsViewValidForCallScope } from "../../context/request-tool-results-scope.js";
import type { RequestToolResultsView } from "../../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint } from "../../context/semantic-compaction/contracts.js";
import { projectUnsharedWorkerObjective } from "../../context/super-dependency-observations.js";
import type { RoleCallFrame } from "../../orchestration/role-calls/index.js";
import { isWorkerCapabilityAssignmentProvenanceValid } from "../../orchestration/worker-capabilities/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { projectWorkerDecisionCallIdentity, type WorkerResultAuthorSource } from "./contracts.js";
import type { WorkerDecisionCapabilitySource } from "./input.js";

const ACCEPTED_ASSESSMENT = Symbol("acceptedWorkerEvidenceAssessment");
const ESTABLISHED_MAX_LENGTH = 2_000;
const REMAINING_MAX_LENGTH = 1_000;

export type WorkerEvidenceAssessmentDecision = Readonly<{
  requiresExecution: boolean;
  established: string;
  remaining: string;
  evidenceRefs: readonly string[];
}>;

export type WorkerEvidenceAssessmentReceipt = Readonly<{
  /** The same immutable base input is retained across this activation's phases. */
  contextMessages: readonly ChatMessage[];
  binding: Readonly<{
    requestId: string;
    callId: string;
    parentCallId: string;
    invocationAttempt: number;
    objectiveFingerprint: string;
    sourceRevision: number;
    evidenceFingerprint: string;
    evidenceRefs: readonly string[];
  }>;
  decision: WorkerEvidenceAssessmentDecision;
}>;

type AssessmentContext = Readonly<{
  call: RoleCallFrame;
  requestToolResults: RequestToolResultsView;
  capabilitySource?: WorkerDecisionCapabilitySource;
}>;

type WorkerEvidenceAssessmentInput = Readonly<{
  call: RoleCallFrame;
  source: WorkerResultAuthorSource;
  contextMessages: readonly ChatMessage[];
  capabilitySource?: WorkerDecisionCapabilitySource;
}>;

export type PreparedWorkerEvidenceAssessment = Readonly<{
  state: AssessmentContext;
  binding: WorkerEvidenceAssessmentReceipt["binding"];
  contextMessages: readonly ChatMessage[];
}>;

export function buildWorkerEvidenceAssignment(
  { binding, contextMessages }: PreparedWorkerEvidenceAssessment,
  objective: string,
): string {
  return JSON.stringify({
    kind: "runtime_worker_evidence_assignment_v1",
    ...binding,
    objective: projectUnsharedWorkerObjective(objective, binding, contextMessages),
  });
}

export function prepareWorkerEvidenceAssessment(
  request: Pick<RequestExecutionScope, "requestId">,
  options: WorkerEvidenceAssessmentInput,
): PreparedWorkerEvidenceAssessment {
  const state = { ...options, requestToolResults: options.source.requestToolResults };
  const binding = projectAssessmentBinding(request, state, options.contextMessages);
  assertAssessmentSource(options.source, request.requestId, options.call);
  if (options.contextMessages.some((message) => !Object.isFrozen(message)))
    throw new Error("worker_evidence_shared_context_mutable");
  const evidenceMessages = [
    ...(options.source.coreSkillReadMessages ?? []),
    ...(options.source.requestToolResultsContextMessage ? [options.source.requestToolResultsContextMessage] : []),
    ...(options.source.operationSupervisionEvidenceContextMessage ? [options.source.operationSupervisionEvidenceContextMessage] : []),
  ];
  if (evidenceMessages.some((message) => !options.contextMessages.includes(message)))
    throw new Error("worker_evidence_shared_context_incomplete");
  return Object.freeze({ state, binding, contextMessages: Object.freeze([...options.contextMessages]) });
}

export function acceptWorkerEvidenceAssessment(
  request: Pick<RequestExecutionScope, "requestId">,
  prepared: PreparedWorkerEvidenceAssessment,
  decision: WorkerEvidenceAssessmentDecision,
): WorkerEvidenceAssessmentReceipt {
  const receipt = { binding: prepared.binding, decision, contextMessages: prepared.contextMessages };
  Object.defineProperty(receipt, ACCEPTED_ASSESSMENT, { value: receipt });
  Object.freeze(receipt);
  assertWorkerEvidenceAssessmentApplicable(receipt, request, prepared.state);
  return receipt;
}

export function assertWorkerEvidenceAssessmentApplicable(
  receipt: WorkerEvidenceAssessmentReceipt,
  request: Pick<RequestExecutionScope, "requestId">,
  state: AssessmentContext,
): void {
  const expected = projectAssessmentBinding(request, state, receipt.contextMessages);
  if (
    !Object.isFrozen(receipt) ||
    !Object.isFrozen(receipt.contextMessages) ||
    receipt.contextMessages.some((message) => !Object.isFrozen(message)) ||
    Object.getOwnPropertyDescriptor(receipt, ACCEPTED_ASSESSMENT)?.value !== receipt ||
    JSON.stringify(receipt.binding) !== JSON.stringify(expected)
  ) throw new Error("worker_evidence_assessment_not_applicable");
}

export function buildWorkerEvidenceAssessmentMessage(
  receipt: WorkerEvidenceAssessmentReceipt,
): ChatMessage {
  if (Object.getOwnPropertyDescriptor(receipt, ACCEPTED_ASSESSMENT)?.value !== receipt)
    throw new Error("worker_evidence_assessment_not_accepted");
  return Object.freeze({
    role: "user" as const,
    content: JSON.stringify({
      kind: "runtime_worker_evidence_assessment_v1",
      authority: "accepted_worker_decision",
      presenceEffect: "Use this accepted assessment for the bound call; it is not a new execution or evidence beyond its cited sources.",
      binding: receipt.binding,
      decision: receipt.decision,
    }),
  });
}

function projectAssessmentBinding(
  request: Pick<RequestExecutionScope, "requestId">,
  state: AssessmentContext,
  contextMessages: readonly ChatMessage[],
): WorkerEvidenceAssessmentReceipt["binding"] {
  const identity = projectWorkerDecisionCallIdentity(state.call);
  const { capabilitySource: canonical, requestToolResults: view } = state;
  if (!Object.isFrozen(view) || !Object.isFrozen(view.results) ||
    !Number.isSafeInteger(view.sourceRevision) || view.sourceRevision < 0)
    throw new Error("worker_evidence_results_context_invalid");
  if (canonical && (
    canonical.ledger.current() !== canonical.head ||
    canonical.head.state.requestId !== request.requestId ||
    canonical.head.revision !== view.sourceRevision ||
    canonical.head.state.activeCallId !== state.call.callId ||
    !canonical.head.state.calls.includes(state.call) ||
    canonical.binding.ledger !== canonical.ledger ||
    canonical.binding.requestId !== request.requestId ||
    canonical.binding.callId !== state.call.callId ||
    canonical.binding.invocationAttempt !== identity.invocationAttempt
  )) throw new Error("worker_evidence_canonical_context_stale");
  const baseEvidenceRefs = [
    ...view.results.map(({ executionId }) => executionId),
    ...state.call.dependencyResultRefs,
  ];
  if (new Set(baseEvidenceRefs).size !== baseEvidenceRefs.length)
    throw new Error("worker_evidence_references_invalid");
  const supervisionEvidence = contextMessages.flatMap((message) => {
    const binding = readOperationSupervisionEvidenceBinding(message);
    if (!binding) return [];
    assertOperationSupervisionEvidenceContext(binding, {
      requestId: request.requestId,
      call: state.call,
      sourceRevision: view.sourceRevision,
      consumer: MODEL_STEPS.WORKER_EVIDENCE,
    });
    return [binding.exactEntriesJson];
  });
  const supervisionRefs = supervisionEvidence.flatMap((content) =>
    (JSON.parse(content) as readonly OperationSupervisionEvidenceEntry[])
      .map(({ originExecutionId }) => originExecutionId),
  );
  const evidenceRefs = Object.freeze([...new Set([...baseEvidenceRefs, ...supervisionRefs])]);
  return Object.freeze({
    requestId: request.requestId,
    callId: identity.callId,
    parentCallId: identity.parentCallId,
    invocationAttempt: identity.invocationAttempt,
    objectiveFingerprint: createSemanticCompactionSha256Fingerprint(state.call.objective!),
    sourceRevision: view.sourceRevision,
    evidenceFingerprint: createSemanticCompactionSha256Fingerprint(JSON.stringify({
      results: view.results,
      dependencyResultRefs: state.call.dependencyResultRefs,
      supervisionEvidence,
    })),
    evidenceRefs,
  });
}

function assertAssessmentSource(source: WorkerResultAuthorSource, requestId: string, call: RoleCallFrame): void {
  const identity = projectWorkerDecisionCallIdentity(call);
  if (
    !Object.isFrozen(source) || source.objective !== call.objective ||
    source.callId !== identity.callId || source.parentCallId !== identity.parentCallId ||
    source.depth !== identity.depth || source.invocationAttempt !== identity.invocationAttempt ||
    !isWorkerCapabilityAssignmentProvenanceValid(source.assignmentProvenance, source, requestId) ||
    !isRequestToolResultsViewValidForCallScope(source.requestToolResults, source.callId, source.assignmentProvenance !== undefined) ||
    JSON.stringify(source.dependencyResults.map(({ resultRef }) => resultRef)) !== JSON.stringify(call.dependencyResultRefs) ||
    (source.requestToolResults.results.length > 0 && !source.requestToolResultsContextMessage) ||
    (source.requestToolResultsContextMessage !== undefined && !isRequestToolResultsMessageBoundToView(source.requestToolResultsContextMessage, source.requestToolResults))
  ) throw new Error("worker_evidence_source_context_invalid");
}

/** The action determines readiness. Only the evidence fields are model-authored. */
export function createWorkerAssessmentSchema(
  evidenceRefs: readonly string[],
  remainingConstraint?: { minLength: 1 } | { enum: [""] },
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      established: { type: "string", maxLength: ESTABLISHED_MAX_LENGTH },
      remaining: { type: "string", maxLength: REMAINING_MAX_LENGTH, ...remainingConstraint },
      evidenceRefs: {
        type: "array", maxItems: evidenceRefs.length, uniqueItems: true,
        items: evidenceRefs.length > 0 ? { type: "string", enum: [...evidenceRefs] } : { type: "string" },
      },
    },
    required: ["established", "remaining", "evidenceRefs"],
    additionalProperties: false,
  };
}

export function readWorkerEvidenceAssessment(
  record: Record<string, unknown>,
  evidenceRefs: readonly string[],
): WorkerEvidenceAssessmentDecision | undefined {
  if (Object.keys(record).length !== 4 || typeof record.requiresExecution !== "boolean") return undefined;
  if (typeof record.established !== "string" || record.established.length > ESTABLISHED_MAX_LENGTH) return undefined;
  if (typeof record.remaining !== "string" || record.remaining.length > REMAINING_MAX_LENGTH) return undefined;
  if (record.requiresExecution ? record.remaining.trim().length === 0 : record.remaining.length !== 0) return undefined;
  if (!hasDistinctSuppliedEvidenceRefs(record.evidenceRefs, evidenceRefs)) return undefined;
  return Object.freeze({
    requiresExecution: record.requiresExecution,
    established: record.established,
    remaining: record.remaining,
    evidenceRefs: Object.freeze([...record.evidenceRefs]),
  });
}

function hasDistinctSuppliedEvidenceRefs(value: unknown, supplied: readonly string[]): value is string[] {
  if (!Array.isArray(value) || new Set(value).size !== value.length) return false;
  return value.every((ref) => typeof ref === "string" && supplied.includes(ref));
}
