import { hasExactKeys, isPlainObject } from "./contract-fields.js";
import type { ToolNormalInvocationInput } from "./contracts.js";

/** An opaque, plugin-issued data field usable as a string input in the same request. */
export type ToolOperationResultReference = Readonly<{
  dataField: string;
  consumerOperationId: string;
  inputParam: string;
}>;

export const TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX = 8;
const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u;
const OPERATION_ID = /^[a-z][a-z0-9._-]{0,63}$/u;

export function isOperationResultReferenceFieldName(value: unknown): value is string {
  return typeof value === "string" && FIELD_NAME.test(value) &&
    value !== "constructor" && value !== "prototype";
}

export function isOperationResultReferenceOperationId(value: unknown): value is string {
  return typeof value === "string" && OPERATION_ID.test(value);
}

export function parseOptionalToolResultReferences(
  value: unknown,
  path: string,
): Readonly<{ resultReferences?: readonly ToolOperationResultReference[] }> {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length === 0 || value.length > TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX)
    throw new Error(`${path} must contain one to ${TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX} declarations`);
  const seen = new Set<string>();
  const declarations = value.map((item: unknown, index) => {
    if (!isPlainObject(item) || !hasExactKeys(item, ["dataField", "consumerOperationId", "inputParam"]) ||
        !isOperationResultReferenceFieldName(item.dataField) || !isOperationResultReferenceFieldName(item.inputParam) ||
        !isOperationResultReferenceOperationId(item.consumerOperationId))
      throw new Error(`${path}[${index}] must name a data field, consumer operation and string input`);
    const key = `${item.consumerOperationId}:${item.inputParam}`;
    if (seen.has(key)) throw new Error(`${path} repeats consumer input ${key}`);
    seen.add(key);
    return Object.freeze({
      dataField: item.dataField, consumerOperationId: item.consumerOperationId, inputParam: item.inputParam,
    });
  });
  return { resultReferences: Object.freeze(declarations) };
}

type Operation = Readonly<{
  input: ToolNormalInvocationInput;
  resultReferences?: readonly ToolOperationResultReference[];
}>;

/** Resolve against the declaring plugin's complete manifest, before configuration filters. */
export function validatePluginResultReferenceConsumers(
  capabilities: Record<string, Readonly<{ operations: Readonly<Record<string, Operation>> }>>,
): void {
  const operations = Object.values(capabilities).flatMap(({ operations }) => Object.entries(operations));
  for (const [producerId, producer] of operations) {
    for (const { consumerOperationId, inputParam } of producer.resultReferences ?? []) {
      const matches = operations.filter(([id]) => id === consumerOperationId);
      const properties = matches[0]?.[1].input?.properties;
      if (matches.length !== 1 || !properties || !Object.hasOwn(properties, inputParam) ||
          properties[inputParam]?.type !== "string")
        throw new Error(`${producerId}.resultReferences requires one consumer ${consumerOperationId} with string input ${inputParam}`);
    }
  }
}
