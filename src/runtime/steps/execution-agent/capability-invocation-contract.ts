import {
  CAPABILITY_CONTROL_ID_MAX_LENGTH,
  type CapabilityControlsPartition,
  type CapabilityControlsSchema,
} from "../../orchestration/capability-adapters/index.js";

import type { ExecutionAgentDecisionValidationIssue } from "./contracts.js";

export const EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH = 4_096;

const EXECUTION_AGENT_OPERATION_OBJECTIVE_DESCRIPTION =
  "Complete bounded operation for this invocation, including all changes its payload must make. This is internal execution input for controls and payload authoring, not client-facing status, and cannot add unrelated request outcomes.";

type ParsedExecutionOperationObjective =
  | Readonly<{ ok: true; value?: string }>
  | Readonly<{ ok: false }>;

export function requiresExecutionOperationObjective(
  partition: CapabilityControlsPartition,
  requiresPayloadAuthoringObjective = false,
): boolean {
  if (requiresPayloadAuthoringObjective) return true;
  return Object.keys(partition.remainingSchema.properties).length > 0;
}

export function executionOperationObjectiveSchema(): Record<string, unknown> {
  return {
    type: "string",
    minLength: 1,
    maxLength: EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH,
    description: EXECUTION_AGENT_OPERATION_OBJECTIVE_DESCRIPTION,
  };
}

export function parseExecutionOperationObjective(
  params: Readonly<{
    value: unknown;
    required: boolean;
    path: string;
    issues: ExecutionAgentDecisionValidationIssue[];
  }>,
): ParsedExecutionOperationObjective {
  if (!params.required) return Object.freeze({ ok: true as const });
  const normalized =
    typeof params.value === "string" ? params.value.trim() : "";
  if (
    typeof params.value !== "string" ||
    normalized.length === 0 ||
    params.value.length > EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH
  ) {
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
  observedToolSchema?: CapabilityControlsSchema,
): unknown {
  const record = asRecord(value);
  if (!record) return value;
  const required = new Set(schema.required);
  return Object.fromEntries(
    Object.entries(record).filter(
      ([controlId, controlValue]) => {
        if (controlValue !== null || required.has(controlId)) return true;
        if (Object.hasOwn(schema.properties, controlId)) return false;
        // A null unknown to an observation's entire contract cannot select or restrict it.
        return !observedToolSchema || Object.hasOwn(observedToolSchema.properties, controlId);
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
