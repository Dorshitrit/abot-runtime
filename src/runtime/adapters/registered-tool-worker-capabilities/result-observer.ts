import type { RoleCapabilityResultReference } from "../../orchestration/role-calls/index.js";
import type {
  ToolActionSummary,
  ToolExecutionResult,
} from "../../../capabilities/tool-types.js";
import type { WorkerCapabilityAdapterResult } from "../../orchestration/worker-capabilities/index.js";
import type { RegisteredToolNormalInvocationResult } from "../registered-tool-normal-invocations.js";
import { executionProtocolError } from "./errors.js";
import { createRegisteredToolWorkerFailureOutcomeFingerprint } from "./failure-outcome-fingerprint.js";
import {
  attachTargetReferences,
  captureRegisteredToolResult,
  projectToolTargetReferences,
  validateToolExecutionResult,
} from "./result-evidence.js";
import { isPlainRecord, nonEmpty, safeIssueCode } from "./values.js";

type ProjectedWorkerCapabilityAdapterResult =
  | Extract<WorkerCapabilityAdapterResult, { outcome: "succeeded" }>
  | Omit<
      Extract<WorkerCapabilityAdapterResult, { outcome: "failed" }>,
      "failureOutcomeFingerprint"
    >;

type ProjectedExternalResult = Readonly<{
  result: ProjectedWorkerCapabilityAdapterResult;
  sourceIssueCode?: string;
}>;

type ObservedExternalResult = Readonly<{
  result: WorkerCapabilityAdapterResult;
  sourceIssueCode?: string;
}>;

export function observeExternalResult(
  input: RegisteredToolNormalInvocationResult,
  expectedEffect: "read_only" | "mutating" | "mixed" | undefined,
  selectedReferences: readonly RoleCapabilityResultReference[] = [],
): ObservedExternalResult {
  const observed = projectExternalResult(input, expectedEffect);
  const exactResult = captureRegisteredToolResult(input, selectedReferences);
  // Failure identity depends on completed actions, independent of selected controls.
  const completionReferences =
    input.status === "executed"
      ? projectToolTargetReferences(input.completionActions)
      : [];
  const { references: _selectedReferences, ...exactWithoutReferences } =
    exactResult;
  const failureFingerprintSource = completionReferences.length
    ? { ...exactWithoutReferences, references: completionReferences }
    : exactWithoutReferences;
  return Object.freeze({
    ...observed,
    result: attachTargetReferences(
      observed.result.outcome === "failed"
        ? Object.freeze({
            ...observed.result,
            exactResult,
            failureOutcomeFingerprint:
              createRegisteredToolWorkerFailureOutcomeFingerprint(
                failureFingerprintSource,
              ),
          })
        : Object.freeze({
            ...observed.result,
            exactResult,
          }),
      selectedReferences,
    ),
  });
}

function confirmsMutation(result: ToolExecutionResult): boolean {
  return result.ok && result.data?.mutationEvidence === true;
}

function successfulObservationOutput(result: ToolExecutionResult): string | undefined {
  return result.ok ? nonEmpty(result.content) : undefined;
}

function confirmsMixedObservation(result: ToolExecutionResult): boolean {
  if (!result.ok) return false;
  return successfulObservationOutput(result) !== undefined ||
    result.data?.currentStateEvidence === true ||
    result.data?.stateAlreadySatisfied === true;
}

function successfulResult(
  completionActions: readonly ToolActionSummary[],
): ProjectedExternalResult {
  const references = projectToolTargetReferences(completionActions);
  return Object.freeze({
    result: Object.freeze({
      outcome: "succeeded",
      ...(references.length > 0 ? { references } : {}),
    }),
  });
}

function projectExternalResult(
  input: RegisteredToolNormalInvocationResult,
  expectedEffect: "read_only" | "mutating" | "mixed" | undefined,
): ProjectedExternalResult {
  if (!isPlainRecord(input)) {
    throw executionProtocolError("result_not_object");
  }
  if (input.status === "rejected") {
    const sourceIssueCode = safeIssueCode(input.code);
    if (!sourceIssueCode || !nonEmpty(input.message)) {
      throw executionProtocolError("rejection_invalid");
    }
    return Object.freeze({
      result: Object.freeze({
        outcome: "failed",
      }),
      sourceIssueCode,
    });
  }
  if (input.status !== "executed" || input.effect !== expectedEffect) {
    throw executionProtocolError("effect_or_status_invalid");
  }
  const result = input.result as unknown;
  validateToolExecutionResult(result);
  const execution = result as ToolExecutionResult;
  if (expectedEffect === undefined) {
    // Plugin payloads are evidence for the model. Only the status controls settlement.
    if (execution.ok) return successfulResult(input.completionActions);
    return {
      result: { outcome: "failed" },
      sourceIssueCode: safeIssueCode(execution.errorCode) ?? "tool_execution_failed",
    };
  }
  // Only Runtime-owned operations declare an effect. Their receipts are internal.
  if (expectedEffect === "mixed") {
    return observeMixedResult(execution, input.completionActions);
  }
  if (expectedEffect === "mutating") {
    return observeMutationResult(
      execution,
      input.completionActions,
    );
  }
  if (execution.ok) {
    const output = successfulObservationOutput(execution);
    if (!output) {
      return Object.freeze({
        result: Object.freeze({
          outcome: "failed",
          summary: "The observation capability returned no usable result.",
        }),
        sourceIssueCode: "observation_output_missing",
      });
    }
    return successfulResult(input.completionActions);
  }
  return Object.freeze({
    result: Object.freeze({
      outcome: "failed",
      ...(!nonEmpty(execution.error) && !nonEmpty(execution.content)
        ? { summary: "The observation capability reported an execution failure." } : {}),
    }),
    sourceIssueCode:
      safeIssueCode(execution.errorCode) ?? "tool_execution_failed",
  });
}

function observeMixedResult(
  execution: ToolExecutionResult,
  completionActions: readonly ToolActionSummary[],
): ProjectedExternalResult {
  if (confirmsMutation(execution)) return successfulResult(completionActions);
  if (confirmsMixedObservation(execution)) {
    return Object.freeze({
      result: Object.freeze({
        outcome: "succeeded",
        ...(!nonEmpty(execution.content) ? { summary: "The capability confirmed the requested external state without a mutation." } : {}),
      }),
    });
  }
  return Object.freeze({
    result: Object.freeze({
      outcome: "failed",
      ...(!nonEmpty(execution.error) && !nonEmpty(execution.content)
        ? { summary: (execution.ok
            ? "The mixed capability returned no usable observation or mutation evidence."
            : "The mixed capability reported an execution failure.") } : {}),
    }),
    sourceIssueCode:
      safeIssueCode(execution.errorCode) ??
      (execution.ok
        ? "mixed_effect_evidence_missing"
        : "tool_execution_failed"),
  });
}

function observeMutationResult(
  execution: ToolExecutionResult,
  completionActions: readonly ToolActionSummary[],
): ProjectedExternalResult {
  if (confirmsMutation(execution)) return successfulResult(completionActions);
  return Object.freeze({
    result: Object.freeze({
      outcome: "failed",
      ...(!nonEmpty(execution.error) && !nonEmpty(execution.content)
        ? { summary: (execution.ok
            ? "The capability returned no explicit mutation evidence."
            : "The mutation capability reported an execution failure.") } : {}),
    }),
    sourceIssueCode:
      safeIssueCode(execution.errorCode) ??
      (execution.ok ? "mutation_evidence_missing" : "tool_execution_failed"),
  });
}
export {
  attachTargetReferences,
  projectSelectedTargetReferences,
  requireCapabilityAdapterResult,
} from "./result-evidence.js";
