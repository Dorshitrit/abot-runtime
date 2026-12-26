import type { CapabilityControlsPartition } from "../orchestration/capability-adapters/index.js";

export const OPERATION_OBJECTIVE_MAX_LENGTH = 4_096;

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
    maxLength: OPERATION_OBJECTIVE_MAX_LENGTH,
  };
}

export function normalizeOperationObjective(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > OPERATION_OBJECTIVE_MAX_LENGTH) return undefined;
  return value.trim() || undefined;
}
