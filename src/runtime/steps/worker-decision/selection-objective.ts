import type { WorkerCapabilityControlsPartition } from "../../orchestration/worker-capabilities/index.js";
import { normalizeOperationObjective, requiresExecutionOperationObjective } from "../operation-objective.js";
import { WORKER_CAPABILITY_AUTHORING_OBJECTIVE_MAX_LENGTH, type WorkerOperationSelection } from "./contracts.js";

/** A payload task already describes the operation. Never request both fields. */
export function workerObjectiveField(
  partition: WorkerCapabilityControlsPartition,
  requiresPayloadAuthoringObjective = false,
): "authoringObjective" | "operationObjective" | undefined {
  if (requiresPayloadAuthoringObjective) return "authoringObjective";
  return requiresExecutionOperationObjective(partition) ? "operationObjective" : undefined;
}

export function hasValidWorkerObjective(
  selection: WorkerOperationSelection,
  field: ReturnType<typeof workerObjectiveField>,
): boolean {
  if (Object.hasOwn(selection, "authoringObjective") !== (field === "authoringObjective")) return false;
  if (Object.hasOwn(selection, "operationObjective") !== (field === "operationObjective")) return false;
  if (!field) return true;
  const value = selection[field];
  if (typeof value !== "string") return false;
  return field === "operationObjective"
    ? normalizeOperationObjective(value) === value
    : value.length > 0 && value.trim() === value && value.length <= WORKER_CAPABILITY_AUTHORING_OBJECTIVE_MAX_LENGTH;
}
