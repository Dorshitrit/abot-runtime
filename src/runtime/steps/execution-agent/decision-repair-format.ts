import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import type { StructuredModelRepairFormat } from "../../model/invoke-structured-step.js";
import { STRUCTURED_DECISION_ENVELOPE_KEY } from "../../model/structured-decision-envelope.js";
import type { ExecutionAgentDecisionAction } from "./contracts.js";
import { readRepairBatch, repairBatchSchema } from "./decision-repair-batch.js";
import { stableDecisionObject } from "./stable-decision-schema.js";

type Schema = Record<string, unknown>;
type DecisionChoice = Readonly<{ action: string; capabilityIds: readonly string[] }>;
/** The decision variants one repair may answer with. */
type Offer = readonly Schema[];

const SINGLE_INVOCATION: ExecutionAgentDecisionAction = "invoke_capability";
const BATCH_INVOCATION: ExecutionAgentDecisionAction = "invoke_capabilities";
const LOCAL_DEFINITION_PREFIX = "#/$defs/";

/**
 * After an output that violated the decision schema, the repair offers only
 * what that output chose: the chosen action and, for a capability, its own
 * variant. A batch keeps the capabilities it names and nothing else, as a
 * batch and as single invocations, so a batch of one can become one
 * invocation. Smaller offers follow it (the batch alone, then its first
 * capability) for a provider whose limits the whole offer exceeds. Without a
 * readable choice, prefer a complete decision. Only when that does not fit
 * do capability variants shrink to their selections for the next repair.
 */
export function resolveExecutionDecisionRepairFormat(
  rejectedOutput: string,
  format: ModelGatewayJsonSchemaFormat,
): StructuredModelRepairFormat | undefined {
  const variants = readDecisionVariants(format.schema);
  if (!variants) return undefined;
  const choice = readDecisionChoice(rejectedOutput);
  const chosen = choice ? offersForChoice(variants, choice) : [];
  const kind = chosen.length > 0 ? "narrowed" : "full";
  const offers = kind === "narrowed" ? chosen : distinctOffers([variants, collapseCapabilityVariants(variants)]);
  return Object.freeze({ kind, subsets: Object.freeze(offers.map((offer) => withDecisionVariants(format.schema, offer))) });
}

function readDecisionVariants(schema: Schema): Offer | undefined {
  const decision = asRecord(asRecord(schema.properties)?.[STRUCTURED_DECISION_ENVELOPE_KEY]);
  if (!decision) return undefined;
  const variants = Array.isArray(decision.anyOf) ? decision.anyOf.map(asRecord) : [decision];
  return variants.every((variant) => variant && actionsOf(variant)) ? variants as Schema[] : undefined;
}

/**
 * Rejected outputs carry the choice in the envelope, as a JSON string, wrapped
 * twice, or at the root, and may name a capability without the action.
 */
function readDecisionChoice(text: string): DecisionChoice | undefined {
  let decoded: unknown;
  try { decoded = JSON.parse(text); } catch { return undefined; }
  const root = asRecord(decoded);
  if (!root) return undefined;
  const enveloped = readRecord(root[STRUCTURED_DECISION_ENVELOPE_KEY]);
  for (const candidate of [enveloped, readRecord(enveloped?.[STRUCTURED_DECISION_ENVELOPE_KEY]), root]) {
    const choice = choiceOf(candidate && readRepairBatch(candidate));
    if (choice) return choice;
  }
  return undefined;
}

function choiceOf(record: Schema | undefined): DecisionChoice | undefined {
  const action = record && chosenAction(record);
  if (!record || !action) return undefined;
  const invoked = action === BATCH_INVOCATION && Array.isArray(record.invocations)
    ? record.invocations.map((invocation) => asRecord(invocation)?.capabilityId) : [record.capabilityId];
  return { action, capabilityIds: [...new Set(invoked.filter((id): id is string => typeof id === "string"))] };
}

/** The stated action, or one invocation when the output names a capability and no batch beside it. */
function chosenAction(record: Schema): string | undefined {
  if (typeof record.action === "string") return record.action;
  return namesOneCapability(record) ? SINGLE_INVOCATION : undefined;
}

/** With a capability and a batch side by side the output chose neither, so no choice is read from it. */
function namesOneCapability(record: Schema): boolean {
  return typeof record.capabilityId === "string" && !Object.hasOwn(record, "invocations");
}

/** Offers for a choice that was read, most complete first; none when the schema offers nothing it chose. */
function offersForChoice(variants: Offer, choice: DecisionChoice): readonly Offer[] {
  if (choice.action === SINGLE_INVOCATION) return distinctOffers([singleInvocations(variants, choice.capabilityIds)]);
  if (choice.action !== BATCH_INVOCATION) return distinctOffers([variants.filter((variant) => offersAction(variant, choice.action))]);
  const batches = variants.filter((variant) => offersAction(variant, BATCH_INVOCATION));
  if (batches.length === 0) return [];
  const singles = singleInvocations(variants, choice.capabilityIds);
  const named = batches.flatMap((batch) => narrowBatch(batch, choice.capabilityIds));
  // No capability could be read: the batch stays whole, or names its capabilities for the next repair to narrow.
  if (singles.length === 0 && named.length === 0) return distinctOffers([batches, collapseCapabilityVariants(variants)]);
  const batchable = new Set(batches.flatMap(batchCapabilityIds));
  const namesSeveral = choice.capabilityIds.filter((id) => batchable.has(id)).length > 1;
  const first = choice.capabilityIds.map((id) => singleInvocations(variants, [id])).find((offer) => offer.length > 0) ?? [];
  // A batch needs two invocations, so alone it is an answer only when the output named several capabilities.
  return distinctOffers([[...named, ...singles], namesSeveral ? named : [], first]);
}

function distinctOffers(offers: readonly Offer[]): readonly Offer[] {
  const distinct = new Map<string, Offer>();
  for (const offer of offers) if (offer.length > 0) distinct.set(JSON.stringify(offer), offer);
  return [...distinct.values()];
}

function singleInvocations(variants: Offer, capabilityIds: readonly string[]): Offer {
  return variants.flatMap((variant) => offersAction(variant, SINGLE_INVOCATION) ? narrowCapability(variant, capabilityIds) : []);
}

/** A capability variant or batch alternative, limited to the named capabilities it offers. */
function narrowCapability(schema: Schema, capabilityIds: readonly string[]): Offer {
  const properties = propertiesOf(schema);
  const ids = enumOf(properties.capabilityId)?.filter((id) => capabilityIds.includes(id)) ?? [];
  if (ids.length === 0) return [];
  return [{ ...schema, properties: { ...properties, capabilityId: { ...asRecord(properties.capabilityId), enum: ids } } }];
}

/** The batch with only the alternatives of the named capabilities; nothing when it offers none of them. */
function narrowBatch(batch: Schema, capabilityIds: readonly string[]): Offer {
  const alternatives = batchAlternatives(batch).flatMap((alternative) => narrowCapability(alternative, capabilityIds));
  if (alternatives.length === 0) return [];
  const properties = propertiesOf(batch);
  const items = alternatives.length === 1 ? alternatives[0]! : { anyOf: alternatives };
  return [{ ...batch, properties: { ...properties, invocations: { ...asRecord(properties.invocations), items } } }];
}

function batchAlternatives(batch: Schema): Offer {
  const items = asRecord(asRecord(propertiesOf(batch).invocations)?.items);
  if (!items) return [];
  if (!Array.isArray(items.anyOf)) return [items];
  return items.anyOf.map(asRecord).filter((alternative): alternative is Schema => alternative !== undefined);
}

function batchCapabilityIds(batch: Schema): readonly string[] {
  return batchAlternatives(batch).flatMap((alternative) => enumOf(propertiesOf(alternative).capabilityId) ?? []);
}

function collapseCapabilityVariants(variants: Offer): Offer {
  const collapsed = new Map<string, Schema>();
  for (const variant of variants) {
    const projected = collapseSelection(variant) ?? variant;
    collapsed.set(JSON.stringify(projected), projected);
  }
  return [...collapsed.values()];
}

/** A capability variant without its controls: the selection alone, which the next repair narrows. */
function collapseSelection(variant: Schema): Schema | undefined {
  const { action, capabilityId } = propertiesOf(variant);
  if (offersAction(variant, SINGLE_INVOCATION)) return stableDecisionObject({ action, ...(capabilityId ? { capabilityId } : {}) });
  if (!offersAction(variant, BATCH_INVOCATION)) return undefined;
  const capabilityIds = [...new Set(batchCapabilityIds(variant))];
  if (capabilityIds.length === 0) return stableDecisionObject({ action });
  const selection = stableDecisionObject({ capabilityId: { type: "string", enum: capabilityIds } });
  return stableDecisionObject({ action, invocations: { ...asRecord(propertiesOf(variant).invocations), items: selection } });
}

/** Keeps the envelope and only the definitions the offered variants still reference. */
function withDecisionVariants(schema: Schema, variants: Offer): Schema {
  const { $defs: definitions, ...envelope } = schema;
  const available = { ...asRecord(definitions) };
  const offered = variants.map((variant, index) => offersAction(variant, BATCH_INVOCATION)
    ? repairBatchSchema(variant, available, index) : variant);
  const next: Schema = {
    ...envelope,
    properties: {
      ...asRecord(schema.properties),
      [STRUCTURED_DECISION_ENVELOPE_KEY]: offered.length === 1 ? offered[0] : { anyOf: offered },
    },
  };
  const kept = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const record = asRecord(node);
    if (!record) return;
    for (const [keyword, value] of Object.entries(record)) {
      if (keyword !== "$ref" || typeof value !== "string" || !value.startsWith(LOCAL_DEFINITION_PREFIX)) { visit(value); continue; }
      const name = value.slice(LOCAL_DEFINITION_PREFIX.length);
      if (kept.has(name) || !Object.hasOwn(available, name)) continue;
      kept.add(name);
      visit(available[name]);
    }
  };
  visit(next);
  return kept.size === 0 ? next
    : { ...next, $defs: Object.fromEntries(Object.keys(available).filter((name) => kept.has(name)).map((name) => [name, available[name]])) };
}

function offersAction(variant: Schema, action: string): boolean {
  return actionsOf(variant)?.includes(action) === true;
}

function actionsOf(variant: Schema): readonly string[] | undefined {
  return enumOf(propertiesOf(variant).action);
}

function enumOf(schema: unknown): readonly string[] | undefined {
  const values = asRecord(schema)?.enum;
  return Array.isArray(values) && values.every((value) => typeof value === "string") ? values as string[] : undefined;
}

function propertiesOf(variant: Schema): Schema {
  return asRecord(variant.properties) ?? {};
}

function readRecord(value: unknown): Schema | undefined {
  if (typeof value !== "string") return asRecord(value);
  try { return asRecord(JSON.parse(value)); } catch { return undefined; }
}

function asRecord(value: unknown): Schema | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Schema : undefined;
}
