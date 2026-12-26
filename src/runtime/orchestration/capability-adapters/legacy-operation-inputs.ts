import {
  TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX, isOperationResultReferenceFieldName, isOperationResultReferenceOperationId,
} from "../../../capabilities/normal-invocation/result-references.js";
import { hasExactKeys, isPlainObject } from "../../../capabilities/normal-invocation/contract-fields.js";

/** Older approval checkpoints include these fields in the fingerprinted receipt. Validate and discard them. */
export function validLegacyOperationInputs(input: unknown): boolean {
  if (!Array.isArray(input) || !input.length || input.length > TOOL_OPERATION_RESULT_REFERENCE_LIMIT_MAX) return false;
  const seen = new Set<string>();
  for (const item of input) {
    if (!isPlainObject(item) || !hasExactKeys(item, ["kind", "consumerOperationId", "inputParam", "value"]) ||
        item.kind !== "operation_input" || !isOperationResultReferenceOperationId(item.consumerOperationId) ||
        !isOperationResultReferenceFieldName(item.inputParam) || typeof item.value !== "string" ||
        !item.value.trim().length || item.value.length > 256) return false;
    const binding = item.consumerOperationId + ":" + item.inputParam;
    if (seen.has(binding)) return false;
    seen.add(binding);
  }
  return true;
}
