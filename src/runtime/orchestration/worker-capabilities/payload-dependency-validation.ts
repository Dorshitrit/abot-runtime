import { isDeepStrictEqual } from "node:util";
import { isDependencyObservationList } from "../../context/super-dependency-observations.js";
import { readSuperWorkerCompactionSidecar } from "../../context/super-worker-compaction-sidecar.js";
import {
  isRoleCallResultText,
  projectRoleCallDependencyResults,
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  type RoleCallFrame,
} from "../role-calls/index.js";
import { isRuntimeDelegateRoleId } from "../roles.js";
import type { WorkerCapabilityPayloadAuthor } from "./payload-contracts.js";

type PayloadAuthorInput = Parameters<WorkerCapabilityPayloadAuthor["author"]>[0];

export function isWorkerPayloadDependencyContextValid(
  results: PayloadAuthorInput["dependencyResults"],
  call: RoleCallFrame,
  settledCapabilityResults?: PayloadAuthorInput["settledCapabilityResults"],
): boolean {
  const projected = results ?? [];
  if (
    !Array.isArray(projected) ||
    projected.length !== call.dependencyResultRefs.length
  ) {
    return false;
  }
  if (projected.some((row) => row?.inheritedReportEvidence !== undefined)) {
    const binding = settledCapabilityResults && readSuperWorkerCompactionSidecar(settledCapabilityResults);
    if (!binding || binding.callId !== call.callId || !binding.head.state.calls.includes(call)) return false;
    const canonical = projectRoleCallDependencyResults(binding.head, call);
    if (!projected.every((row, index) => isObjectRecord(row) &&
        isDeepStrictEqual(row.inheritedReportEvidence, canonical[index]?.inheritedReportEvidence))) return false;
  }
  return projected.every((candidate, index) => {
    if (!isObjectRecord(candidate)) return false;
    const keys = Object.keys(candidate);
    const semanticCheckpoints = candidate.semanticCheckpoints;
    const producerObjective = candidate.producerObjective;
    return (
      keys.length >= 5 &&
      keys.length <= 9 &&
      keys.every(
        (key) =>
          key === "resultRef" ||
          key === "producerCallId" ||
          key === "producerObjective" ||
          key === "roleId" ||
          key === "outcome" ||
          key === "summary" ||
          key === "inheritedReportEvidence" ||
          key === "semanticCheckpoints" || key === "observations",
      ) &&
      candidate.resultRef === call.dependencyResultRefs[index] &&
      typeof candidate.producerCallId === "string" &&
      candidate.producerCallId.length > 0 &&
      isOptionalProducerObjectiveValid(producerObjective) &&
      isRuntimeDelegateRoleId(candidate.roleId) &&
      isWorkerPayloadDependencyOutcomeValid(candidate.roleId, candidate.outcome) &&
      isRoleCallResultText(candidate.summary) &&
      (candidate.observations === undefined || isDependencyObservationList(candidate.observations)) &&
      (semanticCheckpoints === undefined ||
        (Array.isArray(semanticCheckpoints) &&
          semanticCheckpoints.length > 0 &&
          semanticCheckpoints.every(
            (checkpoint) =>
              isObjectRecord(checkpoint) &&
              checkpoint.kind === "runtime_semantic_compaction_checkpoint_v2",
          )))
    );
  });
}

function isWorkerPayloadDependencyOutcomeValid(
  roleId: unknown,
  outcome: unknown,
): boolean {
  if (outcome === "completed" || outcome === "failed") return true;
  if (outcome !== "yielded") return false;
  return roleId === "worker";
}

function isOptionalProducerObjectiveValid(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "string") return false;
  if (value.trim().length === 0) return false;
  return value.length <= ROLE_CALL_OBJECTIVE_MAX_LENGTH;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
