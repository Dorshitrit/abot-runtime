import { hasExactKeys, isPlainObject } from "./contract-fields.js";

/** @deprecated Omit resultReferences. Return identifiers in ordinary tool results. */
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

/** Validate the legacy wire shape only. Registration discards the declaration. */
export function validateLegacyResultReferences(value: unknown, path: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0 || value.length > TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX)
    throw new Error(`${path} must contain one to ${TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX} declarations`);
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (!isPlainObject(item) || !hasExactKeys(item, ["dataField", "consumerOperationId", "inputParam"]) ||
        !isOperationResultReferenceFieldName(item.dataField) || !isOperationResultReferenceFieldName(item.inputParam) ||
        !isOperationResultReferenceOperationId(item.consumerOperationId))
      throw new Error(`${path}[${index}] must name a data field, consumer operation and string input`);
    const key = `${item.consumerOperationId}:${item.inputParam}`;
    if (seen.has(key)) throw new Error(`${path} repeats consumer input ${key}`);
    seen.add(key);
  }
}
