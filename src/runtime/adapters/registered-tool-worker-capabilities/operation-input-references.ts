import type {
  ToolExecutionResult,
  ToolNormalInvocationOperation,
} from "../../../capabilities/tool-types.js";
import {
  OPERATION_INPUT_REFERENCE_VALUE_MAX_LENGTH,
  type OperationInputResultReference,
} from "../../orchestration/capability-adapters/result.js";
import { nonEmpty } from "./values.js";

export function confirmsMutation(result: ToolExecutionResult): boolean {
  return result.ok && result.data?.mutationEvidence === true;
}

export function successfulObservationOutput(result: ToolExecutionResult): string | undefined {
  return result.ok ? nonEmpty(result.content) : undefined;
}

export function confirmsMixedObservation(result: ToolExecutionResult): boolean {
  return result.ok && (successfulObservationOutput(result) !== undefined || result.data?.currentStateEvidence === true ||
    result.data?.stateAlreadySatisfied === true);
}

/** Only structured fields issued by the executing plugin's successful operation can become inputs. */
export function projectOperationInputReferences(
  result: ToolExecutionResult,
  operation?: Pick<ToolNormalInvocationOperation, "effect" | "resultReferences">,
): Readonly<{ operationInputReferences?: readonly OperationInputResultReference[] }> {
  if (!operation?.resultReferences?.length || !result.data || !confirmsOperation(operation.effect, result))
    return {};
  const references: OperationInputResultReference[] = [];
  for (const { dataField, consumerOperationId, inputParam } of operation.resultReferences) {
    if (!Object.hasOwn(result.data, dataField)) continue;
    const value = result.data[dataField];
    if (typeof value !== "string" || value.trim().length === 0 || value.length > OPERATION_INPUT_REFERENCE_VALUE_MAX_LENGTH)
      continue;
    references.push(Object.freeze({ kind: "operation_input", consumerOperationId, inputParam, value }));
  }
  return references.length ? { operationInputReferences: Object.freeze(references) } : {};
}

function confirmsOperation(effect: ToolNormalInvocationOperation["effect"], result: ToolExecutionResult): boolean {
  if (effect === "mutating") return confirmsMutation(result);
  if (effect === "read_only") return successfulObservationOutput(result) !== undefined;
  return confirmsMutation(result) || confirmsMixedObservation(result);
}
