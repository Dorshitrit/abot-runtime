import { SESSION_TITLE_INSTRUCTION } from "../session-title-instruction.js";
import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import type { StructuredModelParseResult } from "../../model/invoke-structured-step.js";
import { createStructuredDecisionEnvelopeSchema, readStructuredDecisionEnvelope } from "../../model/structured-decision-envelope.js";
import { SUPERVISOR_ACKNOWLEDGEMENT_MAX_LENGTH, SUPERVISOR_TITLE_MAX_LENGTH } from "./contracts.js";

export type SupervisorPresentation = Readonly<{ acknowledgement?: string; title?: string }>;
export type SupervisorPresentationOptions = Readonly<{ includeAcknowledgement: boolean; includeTitle: boolean }>;

export function createSupervisorPresentationFormat(options: SupervisorPresentationOptions): ModelGatewayJsonSchemaFormat {
  const fields = presentationFields(options);
  return {
    type: "json_schema", name: "supervisor_presentation", strict: true,
    schema: createStructuredDecisionEnvelopeSchema([{
      type: "object",
      properties: Object.fromEntries(fields.map(([name, maxLength]) => [name, { type: "string", minLength: 2, maxLength }])),
      required: fields.map(([name]) => name), additionalProperties: false,
    }]),
    postValidatedSchemaConstraints: fields.map(([name]) => ({
      keyword: "maxLength", path: `/properties/decision/properties/${name}/maxLength`,
    })),
  };
}

export function buildSupervisorPresentationInstructions(options: SupervisorPresentationOptions): string {
  return [
    "Write only the requested acknowledgement and title in the user's language. Follow the JSON schema.",
    "Skip plans, action choices, answers and completion claims.",
    ...(options.includeAcknowledgement ? [`Write acknowledgement in one short sentence, up to ${SUPERVISOR_ACKNOWLEDGEMENT_MAX_LENGTH} characters. State the goal without implementation details or promises about methods.`] : []),
    ...(options.includeTitle ? [`${SESSION_TITLE_INSTRUCTION} Limit the title to ${SUPERVISOR_TITLE_MAX_LENGTH} characters.`] : []),
  ].join("\n");
}

export function parseSupervisorPresentationOutput(text: string, options: SupervisorPresentationOptions): StructuredModelParseResult<SupervisorPresentation> {
  let record: Record<string, unknown> | undefined;
  try { record = readStructuredDecisionEnvelope(JSON.parse(text)); } catch { /* Rejected below. */ }
  const fields = presentationFields(options);
  if (!record || Object.keys(record).length !== fields.length || fields.some(([name, max]) => !isBoundedPresentation(record![name], max))) {
    return { ok: false, stage: "domain_parser", issues: [{ code: "supervisor_presentation_invalid", path: "decision", message: "Return only the requested bounded acknowledgement/title fields." }] };
  }
  return { ok: true, decision: Object.freeze(Object.fromEntries(fields.map(([name]) => [name, (record[name] as string).trim()]))) };
}

function presentationFields(options: SupervisorPresentationOptions): readonly (readonly ["acknowledgement" | "title", number])[] {
  return [
    ...(options.includeAcknowledgement ? [["acknowledgement", SUPERVISOR_ACKNOWLEDGEMENT_MAX_LENGTH] as const] : []),
    ...(options.includeTitle ? [["title", SUPERVISOR_TITLE_MAX_LENGTH] as const] : []),
  ];
}

function isBoundedPresentation(value: unknown, maximum: number): value is string {
  if (typeof value !== "string") return false;
  return value.trim().length >= 2 && value.length <= maximum;
}
