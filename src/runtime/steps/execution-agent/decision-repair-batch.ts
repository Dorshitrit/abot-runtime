import { EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX } from "./contracts.js";
import { asRecord } from "./decision-validation.js";
import { stableDecisionObject, type ExecutionDecisionSchema } from "./stable-decision-schema.js";

/** Some enforced response grammars can require a nonempty list but cannot require two items. */
export function repairBatchSchema(
  variant: ExecutionDecisionSchema, definitions: ExecutionDecisionSchema, index: number,
): ExecutionDecisionSchema {
  const properties = asRecord(variant.properties);
  const list = asRecord(properties?.invocations);
  if (!list?.items || list.minItems !== 2) return variant;
  const name = `repairInvocation${index}`;
  definitions[name] = list.items;
  const item = { $ref: `#/$defs/${name}` };
  const remaining: ExecutionDecisionSchema = { ...list, minItems: 1, items: item };
  if (typeof list.maxItems === "number") remaining.maxItems = list.maxItems - 1;
  const invocations = stableDecisionObject({ first: item, remaining });
  return { ...variant, properties: { ...properties, invocations } };
}

/** Undo only the repair encoding. The ordinary parser still validates the entire ordered batch. */
export function readRepairBatch(decision: Record<string, unknown>): Record<string, unknown> {
  if (decision.action !== "invoke_capabilities") return decision;
  const parts = asRecord(decision.invocations);
  if (!parts || Object.keys(parts).length !== 2 || !Object.hasOwn(parts, "first")) return decision;
  if (!Array.isArray(parts.remaining) || parts.remaining.length >= EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX) return decision;
  return { ...decision, invocations: [parts.first, ...parts.remaining] };
}
