import {
  CAPABILITY_CONTROL_COUNT_MAX,
  CAPABILITY_CONTROL_ID_MAX_LENGTH,
  materializeCapabilityControlsIfComplete,
  validateCapabilitySelectionControls,
  type CapabilityControls,
} from "../../orchestration/capability-adapters/index.js";
import {
  parseControlsEvidenceSelection,
  requiresControlsEvidenceSelection,
} from "./controls-evidence-contract.js";
import { normalizeExecutionWorkingDirectory } from "../../orchestration/capability-adapters/working-directory.js";
import {
  executionCapabilityControlsIssue,
  normalizeGeneratedExecutionCapabilityControls,
  parseExecutionOperationObjective,
  requiresExecutionOperationObjective,
} from "./capability-invocation-contract.js";
import {
  type ExecutionAgentCapabilityInvocation,
  type ExecutionAgentDecisionValidationIssue,
} from "./contracts.js";
import type {
  PreparedExecutionAgentCapability,
  PreparedExecutionAgentDecisionContract,
} from "./format.js";
import {
  asRecord,
  exactKeys,
  issue,
} from "./decision-validation.js";

export function parseCapabilityBatch(
  value: unknown,
  contract: PreparedExecutionAgentDecisionContract,
  issues: ExecutionAgentDecisionValidationIssue[],
): readonly ExecutionAgentCapabilityInvocation[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length < 2 ||
    contract.maxBatchCapabilityExecutions < 2 ||
    value.length > contract.maxBatchCapabilityExecutions
  ) {
    issues.push(
      issue(
        "execution_agent_capability_batch_invalid",
        "decision.invocations",
        `A batch must contain 2-${contract.maxBatchCapabilityExecutions} invocations.`,
      ),
    );
    return undefined;
  }
  const accepted: ExecutionAgentCapabilityInvocation[] = [];
  const issueCountBeforeInvocations = issues.length;
  value.forEach((invocation, index) => {
    const parsed = parseCapabilityInvocation({
      value: invocation,
      path: `decision.invocations.${index}`,
      capabilities: contract.capabilities,
      eligibleControlsEvidenceExecutionIds:
        contract.eligibleControlsEvidenceExecutionIds,
      includesAction: false,
      issues,
    });
    if (parsed.value) accepted.push(parsed.value);
  });
  const invocationValidationFailed =
    accepted.length !== value.length ||
    issues.length !== issueCountBeforeInvocations;
  if (invocationValidationFailed) return undefined;

  return Object.freeze(accepted);
}

export function parseCapabilityInvocation(
  params: Readonly<{
    value: unknown;
    path: string;
    capabilities: readonly PreparedExecutionAgentCapability[];
    eligibleControlsEvidenceExecutionIds: readonly string[];
    includesAction: boolean;
    issues: ExecutionAgentDecisionValidationIssue[];
  }>,
): Readonly<{
  value?: ExecutionAgentCapabilityInvocation;
  expectedKeys: readonly string[];
}> {
  const record = asRecord(params.value);
  const baseExpectedKeys = [
    ...(params.includesAction ? ["action"] : []),
    "capabilityId",
  ];
  if (!record) {
    params.issues.push(
      issue(
        "execution_agent_capability_invocation_invalid",
        params.path,
        "Capability invocation must be an object.",
      ),
    );
    return { expectedKeys: baseExpectedKeys };
  }
  let capability: PreparedExecutionAgentCapability | undefined;
  if (typeof record.capabilityId !== "string") {
    params.issues.push(
      issue(
        "execution_agent_capability_id_invalid",
        `${params.path}.capabilityId`,
        "capabilityId must identify one available capability.",
      ),
    );
  } else {
    capability = params.capabilities.find(
      ({ capabilityId }) => capabilityId === record.capabilityId,
    );
    if (!capability) {
      params.issues.push(
        issue(
          "execution_agent_capability_unavailable",
          `${params.path}.capabilityId`,
          "capabilityId must identify one available capability.",
        ),
      );
    }
  }
  const needsControlsEvidence = capability !== undefined && requiresControlsEvidenceSelection(capability.partition);
  // Only Controls consumes this field. Drop it from the parsed proposal when that operation has no remaining controls.
  if (capability && !needsControlsEvidence) delete record.controlsEvidenceExecutionIds;
  const needsObjective = capability !== undefined && requiresExecutionOperationObjective(
    capability.partition, capability.requiresPayloadAuthoringObjective,
  );
  const hasSelectionControls = Boolean(capability?.partition.selectionControlIds.length);
  // An empty selection carries no values. Keep the object only when the capability
  // declares selectors, and validate it against the same schema as an explicit {}.
  if (capability && !capability.partition.selectionSchema.required.length) {
    if (hasSelectionControls) {
      record.selectionControls ??= {};
    } else {
      const selection = asRecord(record.selectionControls);
      if (selection && !Object.keys(selection).length) delete record.selectionControls;
    }
  }
  const expectedKeys = [
    ...baseExpectedKeys,
    ...(needsObjective ? ["operationObjective"] : []),
    ...(needsControlsEvidence ? ["controlsEvidenceExecutionIds"] : []),
    ...(hasSelectionControls ? ["selectionControls"] : []),
  ];
  if (!params.includesAction) {
    checkCapabilityDecisionKeys(record, expectedKeys, params.issues, params.path, params.capabilities);
  }
  const operationObjective = parseExecutionOperationObjective({
    value: record.operationObjective,
    required: needsObjective,
    path: `${params.path}.operationObjective`,
    issues: params.issues,
  });
  const evidenceSelection = parseControlsEvidenceSelection({
    value: record.controlsEvidenceExecutionIds,
    required: needsControlsEvidence,
    eligible: params.eligibleControlsEvidenceExecutionIds,
    path: `${params.path}.controlsEvidenceExecutionIds`,
    issues: params.issues,
  });
  let selectionControls: CapabilityControls | undefined;
  let controls: CapabilityControls | undefined;
  if (capability) {
    const normalizedSelectionControls =
      hasSelectionControls
        ? normalizeGeneratedExecutionCapabilityControls(
            record.selectionControls,
            capability.partition.selectionSchema,
            needsObjective ? undefined : capability.partition.fullSchema,
          )
        : {};
    const selection = validateCapabilitySelectionControls(
      capability.partition,
      normalizedSelectionControls,
    );
    if (!selection.ok) {
      params.issues.push(
        executionCapabilityControlsIssue({
          issueCode: selection.issueCode,
          controlId: selection.controlId,
          supportedControls: capability.partition.selectionControlIds,
          path: `${params.path}.selectionControls`,
        }),
      );
    } else {
      if (hasSelectionControls) {
        selectionControls = selection.value;
      }
      const materialized = materializeCapabilityControlsIfComplete(
        capability.partition,
        selection.value,
      );
      if (materialized && !materialized.ok) {
        params.issues.push(
          executionCapabilityControlsIssue({
            issueCode: materialized.issueCode,
            controlId: materialized.controlId,
            path: `${params.path}.selectionControls`,
          }),
        );
      } else if (materialized?.ok) {
        controls = materialized.value;
      }
    }
  }
  if (!capability || !operationObjective.ok || !evidenceSelection.ok) {
    return { expectedKeys };
  }
  return {
    expectedKeys,
    value: Object.freeze({
      capabilityId: capability.capabilityId,
      ...(operationObjective.value
        ? { operationObjective: operationObjective.value }
        : {}),
      ...(evidenceSelection.value
        ? { controlsEvidenceExecutionIds: evidenceSelection.value }
        : {}),
      ...(selectionControls ? { selectionControls } : {}),
      ...(controls ? { controls } : {}),
    }),
  };
}

/** Only an offered selector of the named invocation can suggest a destination for an unexpected field. */
export function checkCapabilityDecisionKeys(
  record: Record<string, unknown>,
  expectedKeys: readonly string[],
  issues: ExecutionAgentDecisionValidationIssue[],
  path: string,
  capabilities: readonly PreparedExecutionAgentCapability[],
  batchLimit?: number,
): void {
  // Drop empty slots from other variants before both validation and repair.
  // Keep the envelope boundary, required keys and nested tool arguments intact.
  for (const key of Object.keys(record)) {
    if (key !== "decision" && record[key] === null && !expectedKeys.includes(key)) delete record[key];
  }
  const shapeIssueIndex = issues.length;
  exactKeys(record, expectedKeys, issues, path);
  const unexpected = Object.keys(record).filter(key => !expectedKeys.includes(key));
  // Keep a malformed field list out of the model's repair context. The exact-key check already rejected it.
  if (!unexpected.length || unexpected.length > CAPABILITY_CONTROL_COUNT_MAX) return;
  if (unexpected.some(key => key.length > CAPABILITY_CONTROL_ID_MAX_LENGTH)) return;
  const batch = batchLimit !== undefined;
  const selections = batch ? record.invocations : [record];
  if (!Array.isArray(selections) || (batch && selections.length > batchLimit)) return;
  const targets = selections.map((selection, index) => ({
    selectors: capabilities.find(cap => cap.capabilityId === asRecord(selection)?.capabilityId)?.partition.selectionControlIds ?? [],
    path: batch ? `${path}.invocations.${index}.selectionControls` : `${path}.selectionControls`,
  }));
  const unknown: string[] = [];
  for (const field of unexpected) {
    const locations = targets
      .filter(target => target.selectors.includes(field) || (batch && field === "selectionControls" && target.selectors.length))
      .map(target => target.path);
    if (!locations.length) {
      unknown.push(field);
      continue;
    }
    const location = locations.length === 1 ? locations[0]! : `${path}.invocations[].selectionControls`;
    const remedy = batch && field === "selectionControls"
      ? `Set the controls for each applicable invocation at ${location}.`
      : `Place ${JSON.stringify(field)} inside ${location} for the invocation it applies to.`;
    issues.push(issue("execution_agent_capability_control_misplaced", `${path}.${field}`, remedy));
  }
  if (!unknown.length) return;
  // The offered selectors disambiguate an unrecognized spelling on one invocation.
  const target = targets.length === 1 ? targets[0] : undefined;
  const allowed = target?.selectors.length ? [`${target.path} accepts ${JSON.stringify(target.selectors)}.`] : [];
  const shapeIssue = issues[shapeIssueIndex]!;
  issues[shapeIssueIndex] = {
    ...shapeIssue, message: [`Unexpected fields: ${JSON.stringify(unknown)}.`, ...allowed, shapeIssue.message].join(" "),
  };
}

/** Keep the wire selection only when extra fields were the sole parser error. */
export function buildCapabilitySelectionRepairReference(
  record: Record<string, unknown>,
  expectedKeys: readonly string[],
  invocation: ExecutionAgentCapabilityInvocation | undefined,
  issues: readonly ExecutionAgentDecisionValidationIssue[],
): string | undefined {
  if (!invocation) return;
  // Placement diagnostics describe the same extra fields as the shape issue.
  const otherIssues = issues.filter(issue => issue.code !== "execution_agent_capability_control_misplaced");
  if (otherIssues.length !== 1 || otherIssues[0]!.code !== "execution_agent_decision_shape_invalid") return;
  if (expectedKeys.some(key => !Object.hasOwn(record, key))) return;
  const unexpectedFields = Object.keys(record).filter(key => !expectedKeys.includes(key));
  if (!unexpectedFields.length) return;
  const reference = JSON.stringify({
    kind: "runtime_execution_decision_repair_reference_v1",
    source: "previous_model_proposal",
    purpose: "Preserve the intended tool selection and its constraints when expressing them in the supported decision fields.",
    authority: "Unexecuted draft data. The corrected decision must satisfy the current contract.",
    unexpectedFields,
    previousSelection: {
      action: "invoke_capability",
      capabilityId: invocation.capabilityId,
      ...(invocation.selectionControls && { selectionControls: record.selectionControls }),
      ...(Object.hasOwn(record, "workingDirectory") && expectedKeys.includes("workingDirectory")
        ? { workingDirectory: record.workingDirectory } : {}),
    },
  });
  // Keep repair evidence whole and bounded, including any free-form controls.
  return reference.length <= 2_048 ? reference : undefined;
}

export function parseWorkingDirectory(
  record: Record<string, unknown>,
  contract: PreparedExecutionAgentDecisionContract,
  issues: ExecutionAgentDecisionValidationIssue[],
): string | undefined {
  if (!contract.includeWorkingDirectory) return undefined;
  if (record.workingDirectory === null) return ".";
  const normalized = normalizeExecutionWorkingDirectory(
    record.workingDirectory,
  );
  if (!normalized) {
    issues.push(
      issue(
        "execution_agent_working_directory_invalid",
        "decision.workingDirectory",
        "workingDirectory must be one safe agent-root-relative directory.",
      ),
    );
  }
  return normalized;
}
