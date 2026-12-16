import {
  type RoleCapabilityResultReference,
} from "../../orchestration/role-calls/index.js";
import {
  normalizeCapabilityAdapterResult,
  type CapabilityAdapterResult,
} from "../../orchestration/capability-adapters/index.js";
import type { WorkerCapabilityAdapterResult } from "../../orchestration/worker-capabilities/index.js";
import type { RegisteredToolNormalInvocationResult } from "../registered-tool-normal-invocations.js";
import { projectTargetReferences } from "./result-references.js";
export {
  projectSelectedTargetReferences,
  projectToolTargetReferences,
} from "./result-references.js";
import { projectRegisteredToolResultEnvelope } from "./result-envelope.js";
import { executionProtocolError } from "./errors.js";
import { isPlainRecord, nonEmpty } from "./values.js";

export function attachTargetReferences(
  result: WorkerCapabilityAdapterResult,
  selected: readonly RoleCapabilityResultReference[],
): WorkerCapabilityAdapterResult {
  if (selected.length === 0) return result;
  const references = projectTargetReferences([
    ...selected.map(({ target }) => target),
    ...(result.references ?? []).map(({ target }) => target),
  ]);
  return Object.freeze({
    ...result,
    references,
    ...(result.exactResult
      ? {
          exactResult: requireCapabilityAdapterResult({
            ...result.exactResult,
            references: projectTargetReferences([
              ...selected.map(({ target }) => target),
              ...(result.exactResult.references ?? []).map(
                ({ target }) => target,
              ),
            ]),
          }),
        }
      : {}),
  });
}

export function captureRegisteredToolResult(
  input: RegisteredToolNormalInvocationResult,
  selectedReferences: readonly RoleCapabilityResultReference[] = [],
): CapabilityAdapterResult {
  if (input.status === "rejected") {
    return requireCapabilityAdapterResult({
      kind: "runtime_capability_rejection_v1",
      authority: "runtime",
      status: "rejected",
      stage: "before_external_execution",
      code: input.code,
      message: input.message,
    });
  }
  return requireCapabilityAdapterResult(
    projectRegisteredToolResultEnvelope(
      input.result,
      input.completionActions,
      selectedReferences,
      input.operationInputReferences,
    ),
  );
}

export function requireCapabilityAdapterResult(
  input: unknown,
): CapabilityAdapterResult {
  const normalized = normalizeCapabilityAdapterResult(input);
  if (!normalized.ok) {
    throw executionProtocolError(`canonical_result_${normalized.code}`);
  }
  return normalized.value;
}

export function validateToolExecutionResult(input: unknown): void {
  if (
    !isPlainRecord(input) ||
    typeof input.ok !== "boolean" ||
    !nonEmpty(input.tool) ||
    typeof input.content !== "string" ||
    typeof input.producedNewInformation !== "boolean" ||
    (input.data !== undefined && !isPlainRecord(input.data)) ||
    (isPlainRecord(input.data) &&
      input.data.currentStateEvidence !== undefined &&
      typeof input.data.currentStateEvidence !== "boolean") ||
    (isPlainRecord(input.data) &&
      input.data.mutationEvidence !== undefined &&
      typeof input.data.mutationEvidence !== "boolean") ||
    (isPlainRecord(input.data) &&
      input.data.stateAlreadySatisfied !== undefined &&
      typeof input.data.stateAlreadySatisfied !== "boolean")
  ) {
    throw executionProtocolError("tool_result_invalid");
  }
}
