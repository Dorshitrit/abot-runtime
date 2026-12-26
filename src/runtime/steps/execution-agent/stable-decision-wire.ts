import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import { hasDuplicateJsonObjectMembers } from "../../model/json-object-members.js";
import { readStructuredDecisionEnvelope } from "../../model/structured-decision-envelope.js";
import { EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX, type ExecutionAgentDecisionContractOptions,
  type ExecutionAgentDecisionParseResult } from "./contracts.js";
import { parseExecutionAgentDecisionOutput, parseExecutionAgentDecisionRecord } from "./decision-parsing.js";
import { readRepairBatch } from "./decision-repair-batch.js";
import { asRecord, issue, rejectEnvelope } from "./decision-validation.js";

type WireSchema = {
  type?: string;
  enum?: readonly unknown[];
  $ref?: string;
  $defs?: Record<string, WireSchema>;
  anyOf?: readonly WireSchema[];
  properties?: Record<string, WireSchema>;
  items?: WireSchema;
};
type DecisionFields = Map<string, WireSchema[]>;
type WireRecord = Record<string, unknown>;
class LossyDecisionJsonError extends Error {}

/** Normalize the spelling of an explicit decision before validating it against the live contract. */
export function parseStableExecutionAgentDecisionOutput(
  text: string,
  contract: ExecutionAgentDecisionContractOptions,
  format: ModelGatewayJsonSchemaFormat,
  schemaRepair = false,
): ExecutionAgentDecisionParseResult {
  let normalized: WireRecord | undefined;
  try {
    normalized = canonicalDecisionRecord(text, contract, format, schemaRepair);
  } catch (error) {
    if (!(error instanceof LossyDecisionJsonError)) throw error;
    return rejectEnvelope([issue("execution_agent_wire_json_invalid", "decision", error.message)]);
  }
  return normalized
    ? parseExecutionAgentDecisionRecord(normalized, contract)
    : parseExecutionAgentDecisionOutput(text, contract, schemaRepair);
}

function canonicalDecisionRecord(
  text: string, contract: ExecutionAgentDecisionContractOptions, format: ModelGatewayJsonSchemaFormat, schemaRepair: boolean,
): WireRecord | undefined {
  const decoded = parseJsonText(text);
  const outer = readWireEnvelope(decoded);
  const source = outer ? readWireEnvelope(outer) ?? outer : asRecord(decoded);
  if (typeof source?.action !== "string") return undefined;

  const schema: WireSchema = format.schema;
  const defs = schema.$defs ?? {};
  const fields = decisionFields([schema.properties?.decision], source, defs);
  const decision = readDeclaredValues(schemaRepair ? readRepairBatch(source) : source, fields);
  if (isBoundedInvocationList(decision)) {
    const items = fields.get("invocations")?.map(array => array.items) ?? [];
    decision.invocations = decision.invocations.map(value => {
      const entry = asRecord(value);
      return entry ? readDeclaredValues(entry, decisionFields(items, entry, defs)) : value;
    });
  }

  const omitNullSlot = (name: string, permitsAbsence: boolean) => {
    const declaredNullable = fields.get(name)?.some(choice => choice.type === "null");
    if (permitsAbsence && declaredNullable && decision[name] === null) delete decision[name];
  };
  omitNullSlot("workPlan", true);
  const selectsCapability = decision.action === "invoke_capability" || decision.action === "invoke_capabilities";
  omitNullSlot("workingDirectory", selectsCapability && contract.includeWorkingDirectory !== true);
  return decision;
}

function parseJsonText(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_key, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new LossyDecisionJsonError("Each decision number must be finite.");
      }
      return value;
    });
  } catch (error) {
    if (error instanceof LossyDecisionJsonError) throw error;
    return undefined;
  }
  if (hasDuplicateJsonObjectMembers(text)) {
    throw new LossyDecisionJsonError("Each JSON object in a decision must have unique member names.");
  }
  return parsed;
}

function readWireEnvelope(value: unknown): WireRecord | undefined {
  const envelope = asRecord(value);
  if (typeof envelope?.decision === "string" && Object.keys(envelope).length === 1)
    return asRecord(parseJsonText(envelope.decision));
  return readStructuredDecisionEnvelope(value);
}

function isBoundedInvocationList(record: WireRecord): record is WireRecord & { invocations: unknown[] } {
  return record.action === "invoke_capabilities" && Array.isArray(record.invocations)
    && record.invocations.length <= EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX;
}

/** The EA format uses local definitions and anyOf for its finite alternatives. An unknown shape keeps its wire value. */
function wireAlternatives(schema: WireSchema | undefined, defs: Record<string, WireSchema>): WireSchema[] {
  if (!schema) return [{}];
  if (schema.$ref?.startsWith("#/$defs/")) {
    const definition = defs[schema.$ref.slice("#/$defs/".length)];
    if (!definition || definition.$ref) return [{}];
    return definition.anyOf ? [...definition.anyOf] : [definition];
  }
  if (schema.anyOf) return schema.anyOf.flatMap(choice => wireAlternatives(choice, defs));
  return [schema];
}

function decisionFields(
  variants: readonly (WireSchema | undefined)[], source: WireRecord, defs: Record<string, WireSchema>,
): DecisionFields {
  const fields: DecisionFields = new Map();
  for (const variant of variants.flatMap(schema => wireAlternatives(schema, defs))) {
    const properties = variant.properties;
    if (!properties) continue;
    if (properties.action?.enum && !properties.action.enum.includes(source.action)) continue;
    if (properties.capabilityId?.enum && !properties.capabilityId.enum.includes(source.capabilityId)) continue;
    for (const [field, schema] of Object.entries(properties)) {
      const choices = wireAlternatives(schema, defs);
      fields.set(field, [...(fields.get(field) ?? []), ...choices]);
    }
  }
  return fields;
}

function readDeclaredValues(source: WireRecord, fields: DecisionFields): WireRecord {
  return Object.fromEntries(Object.entries(source).map(([key, value]) =>
    [key, readStructuredValue(value, fields.get(key))]));
}

/** Never reinterpret permitted text. Tool arguments inside a controls object remain exactly as supplied. */
function readStructuredValue(value: unknown, choices: readonly WireSchema[] | undefined): unknown {
  if (typeof value !== "string" || !choices || !/^\s*(?:[\[{]|null\s*$)/u.test(value)) return value;
  if (choices.some(choice => !choice.type || choice.type === "string")) return value;
  const decoded = parseJsonText(value);
  if (typeof decoded !== "object") return value;
  if (decoded === null) return choices.some(choice => choice.type === "null") ? null : value;
  const kind = Array.isArray(decoded) ? "array" : "object";
  return choices.some(choice => choice.type === kind) ? decoded : value;
}
