import {
  CAPABILITY_CONTROL_ID_MAX_LENGTH,
  type CapabilityControlsSchema,
} from "../../orchestration/capability-adapters/index.js";

import type { ExecutionAgentDecisionValidationIssue } from "./contracts.js";

import {
  executionOperationObjectiveSchema as operationObjectiveShape,
  normalizeOperationObjective,
  OPERATION_OBJECTIVE_MAX_LENGTH as EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH,
} from "../operation-objective.js";
export {
  requiresExecutionOperationObjective,
  OPERATION_OBJECTIVE_MAX_LENGTH as EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH,
} from "../operation-objective.js";

const OPERATION_OBJECTIVE_DESCRIPTION =
  "Complete bounded operation for this invocation, including all changes its payload must make. This is internal execution input for controls and payload authoring, not client-facing status, and cannot add unrelated request outcomes.";

export function executionOperationObjectiveSchema(): Record<string, unknown> {
  return { ...operationObjectiveShape(), description: OPERATION_OBJECTIVE_DESCRIPTION };
}

type ParsedExecutionOperationObjective =
  | Readonly<{ ok: true; value?: string }>
  | Readonly<{ ok: false }>;

export function parseExecutionOperationObjective(
  params: Readonly<{
    value: unknown;
    required: boolean;
    path: string;
    issues: ExecutionAgentDecisionValidationIssue[];
  }>,
): ParsedExecutionOperationObjective {
  if (!params.required) return Object.freeze({ ok: true as const });
  const normalized = normalizeOperationObjective(params.value);
  if (!normalized) {
    params.issues.push({
      code: "execution_agent_operation_objective_invalid",
      path: params.path,
      message: `Operation objective must be text of 1-${EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH} characters.`,
    });
    return Object.freeze({ ok: false as const });
  }
  return Object.freeze({ ok: true as const, value: normalized });
}

export function normalizeGeneratedExecutionCapabilityControls(
  value: unknown,
  schema: CapabilityControlsSchema,
  completeToolSchema?: CapabilityControlsSchema,
): unknown {
  const record = asRecord(value);
  if (!record) return value;
  const required = new Set(schema.required);
  return Object.fromEntries(
    Object.entries(record).filter(
      ([controlId, controlValue]) => {
        if (controlValue !== null || required.has(controlId)) return true;
        if (Object.hasOwn(schema.properties, controlId)) return false;
        // Only a complete selection can ignore a null outside its entire contract.
        return !completeToolSchema || Object.hasOwn(completeToolSchema.properties, controlId);
      },
    ),
  );
}

export function executionCapabilityControlsIssue(
  params: Readonly<{
    issueCode: string;
    controlId?: string;
    supportedControls?: readonly string[];
    path: string;
  }>,
): ExecutionAgentDecisionValidationIssue {
  const controlId = params.controlId;
  const boundedId = controlId !== undefined && controlId.length <= CAPABILITY_CONTROL_ID_MAX_LENGTH ? controlId : undefined;
  const path = boundedId ? `${params.path}.${boundedId}` : params.path;
  const label = boundedId !== undefined ? `Capability control ${JSON.stringify(boundedId)}` : "Capability controls";
  const message = params.issueCode === "controls_unknown" && params.supportedControls
    ? `${label} not recognized. Supported controls: ${JSON.stringify(params.supportedControls)}.`
    : `${label} failed ${params.issueCode}.`;
  return { code: `execution_agent_capability_${params.issueCode}`, path, message };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
