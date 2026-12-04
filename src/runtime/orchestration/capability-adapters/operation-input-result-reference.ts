import {
  TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX, isOperationResultReferenceFieldName, isOperationResultReferenceOperationId,
} from "../../../capabilities/normal-invocation/result-references.js";
import { hasExactKeys, isPlainObject } from "../../../capabilities/normal-invocation/contract-fields.js";

export const OPERATION_INPUT_REFERENCE_LIMIT_MAX = TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX;
export const OPERATION_INPUT_REFERENCE_VALUE_MAX_LENGTH = 256;

export type OperationInputResultReference = Readonly<{
  kind: "operation_input";
  consumerOperationId: string;
  inputParam: string;
  value: string;
}>;

/** Input has passed the canonical adapter's JSON data-property capture. */
export function normalizeOperationInputResultReferences(input: unknown): readonly OperationInputResultReference[] | null {
  if (!Array.isArray(input) || !input.length || input.length > OPERATION_INPUT_REFERENCE_LIMIT_MAX) return null;
  const references: OperationInputResultReference[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!isPlainObject(item) || !hasExactKeys(item, ["kind", "consumerOperationId", "inputParam", "value"]) ||
        item.kind !== "operation_input" || !isOperationResultReferenceOperationId(item.consumerOperationId) ||
        !isOperationResultReferenceFieldName(item.inputParam) || typeof item.value !== "string" ||
        !item.value.trim().length || item.value.length > OPERATION_INPUT_REFERENCE_VALUE_MAX_LENGTH) return null;
    const binding = item.consumerOperationId + ":" + item.inputParam;
    if (seen.has(binding)) return null;
    seen.add(binding);
    references.push(Object.freeze({ kind: "operation_input", consumerOperationId: item.consumerOperationId,
      inputParam: item.inputParam, value: item.value }));
  }
  return Object.freeze(references);
}
