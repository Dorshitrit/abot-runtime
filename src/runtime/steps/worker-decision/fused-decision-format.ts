import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import { collectDecisionMaxLengthConstraints } from "../../model/decision-schema.js";
import type { StructuredModelParseResult } from "../../model/invoke-structured-step.js";
import { createStructuredDecisionEnvelopeSchema, readStructuredDecisionEnvelope } from "../../model/structured-decision-envelope.js";
import type { WorkerControlDecision } from "./contracts.js";
import { createAssessmentFormat, parseWorkerEvidenceAssessmentOutput, type WorkerEvidenceAssessmentDecision } from "./evidence-assessment.js";
import { FUSED_ACTION, projectFusedSelectionSchema, readFusedSelection } from "./fused-selection.js";
import type { buildWorkerDecisionInput } from "./input.js";
import { parseWorkerDecisionOutput } from "./parser.js";

export type WorkerFusedDecision = Readonly<{
  assessment: WorkerEvidenceAssessmentDecision;
  selection: WorkerControlDecision;
}>;

type DecisionSchema = Record<string, unknown> & {
  anyOf?: readonly DecisionSchema[];
  properties?: Record<string, Record<string, unknown>>;
};

export function createWorkerFusedDecisionFormat(
  selectionFormat: ModelGatewayJsonSchemaFormat,
  evidenceRefs: readonly string[],
): ModelGatewayJsonSchemaFormat {
  const assessment = decisionSchema(createAssessmentFormat(evidenceRefs));
  const selection = projectFusedSelectionSchema(decisionSchema(selectionFormat));
  const selections = selection.anyOf ?? [selection];
  const ready = selections.filter(isResultSelectionSchema);
  const execution = selections.filter((variant) => !isResultSelectionSchema(variant));
  const schema = createStructuredDecisionEnvelopeSchema([
    ...(ready.length ? [createFusedVariant(assessment, ready, false)] : []),
    ...(execution.length ? [createFusedVariant(assessment, execution, true)] : []),
  ]);
  return {
    type: "json_schema", name: "worker_evidence_and_selection", strict: true,
    schema, postValidatedSchemaConstraints: collectDecisionMaxLengthConstraints(schema),
  };
}

function createFusedVariant(
  assessment: DecisionSchema,
  selections: readonly DecisionSchema[],
  requiresExecution: boolean,
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      selection: selections.length === 1 ? selections[0]! : { anyOf: selections },
      assessment: authoredAssessmentSchema(assessment, {
        ...assessment.properties?.remaining,
        ...(requiresExecution ? { minLength: 1 } : { enum: [""] }),
      }),
    },
    required: ["selection", "assessment"],
    additionalProperties: false,
  };
}

/**
 * The model authors the action itself first; no earlier field decides it. Readiness is that
 * action, so it is derived from the selection, and remaining follows the action already chosen.
 */
export function authoredAssessmentSchema(
  assessment: DecisionSchema,
  remaining: Record<string, unknown> | undefined = assessment.properties?.remaining,
): DecisionSchema {
  const { requiresExecution: _derived, remaining: _remaining, ...authored } = assessment.properties ?? {};
  const { established, ...rest } = authored;
  return {
    ...assessment,
    properties: { ...(established ? { established } : {}), ...(remaining ? { remaining } : {}), ...rest },
    required: (Array.isArray(assessment.required) ? assessment.required : []).filter((key) => key !== "requiresExecution"),
  };
}

function isResultSelectionSchema(schema: DecisionSchema): boolean {
  const actions = schema.properties?.action?.enum;
  return Array.isArray(actions) && actions.length === 1 && actions[0] === FUSED_ACTION.return_result;
}

export function parseWorkerFusedDecision(
  text: string,
  input: ReturnType<typeof buildWorkerDecisionInput>,
  evidenceRefs: readonly string[],
): StructuredModelParseResult<WorkerFusedDecision> {
  let record: Record<string, unknown> | undefined;
  try { record = readStructuredDecisionEnvelope(JSON.parse(text)); } catch { /* Rejected below. */ }
  if (!record || Object.keys(record).length !== 2 || !("assessment" in record) || !("selection" in record))
    return rejectWorkerFusedDecision("Return exactly decision.assessment and decision.selection.");
  const choice = readFusedSelection(record.selection);
  if (!choice) return rejectWorkerFusedDecision("Choose a selection.action from the supplied Worker contract.");
  const requiresExecution = choice.action !== "return_result";
  const authored = record.assessment;
  if (!isAuthoredAssessment(authored)) return rejectWorkerFusedDecision(ASSESSMENT_SHAPE_MESSAGE);
  if (authored.requiresExecution !== undefined && authored.requiresExecution !== requiresExecution)
    return rejectWorkerFusedDecision(READINESS_MESSAGE);
  const assessment = parseWorkerEvidenceAssessmentOutput(
    JSON.stringify({ decision: { ...authored, requiresExecution } }), evidenceRefs);
  if (!assessment.ok) return rejectWorkerFusedDecision(ASSESSMENT_SHAPE_MESSAGE);
  const selection = parseWorkerDecisionOutput(JSON.stringify({ decision: choice }), input.diagnostic, {
    availableCapabilities: input.availableCapabilities,
    maxBatchCapabilityExecutions: input.maxBatchCapabilityExecutions,
    decisionPhase: "capability_selection",
    allowedActions: input.allowedActions,
  });
  if (!selection.ok) return selection;
  return { ok: true, decision: Object.freeze({ assessment: assessment.decision, selection: selection.decision }) };
}

const READINESS_MESSAGE =
  "Use task_completed exactly when the objective needs nothing further from this call and assessment.remaining is empty. Every other action states the unmet work in assessment.remaining.";
const ASSESSMENT_SHAPE_MESSAGE =
  "assessment has established (at most 2000 characters), remaining (at most 1000 characters) and distinct supplied evidenceRefs. remaining states what the objective still needs from this call; it is empty only with task_completed.";

function isAuthoredAssessment(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decisionSchema(format: ModelGatewayJsonSchemaFormat): DecisionSchema {
  const schema = format.schema as { properties?: { decision?: DecisionSchema } };
  if (!schema.properties?.decision) throw new Error("worker_fused_decision_schema_missing");
  return schema.properties.decision;
}

function rejectWorkerFusedDecision(message: string): StructuredModelParseResult<WorkerFusedDecision> {
  return { ok: false, stage: "worker_fused_decision", issues: [{
    code: "worker_fused_decision_inconsistent", path: "decision", message,
  }] };
}
