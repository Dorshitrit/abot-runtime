import { visibleStoredReceipt } from "../../orchestration/role-calls/legacy-result-receipt.js";
import { isDeepStrictEqual } from "node:util";
import { projectExecutionHistoryContent, SUPERVISOR_TOOL_OBSERVATION_KIND } from "../../../sessions/memory/execution-observation.js";
import type { SessionMessage } from "../../../sessions/types.js";
import { coreToolHistoryProjection } from "../../capabilities/core-tool-contracts.js";
import { normalizeCapabilityAdapterResult } from "../../orchestration/capability-adapters/result.js";
import { isRecord } from "../../validation/strict-record.js";
import { projectVisibleExecutionEvidence } from "../execution-result-window.js";

function projectHistoricalTargets(row: Record<string, unknown>, project: (target: string) => string) {
  if (!Array.isArray(row.references)) return row;
  const references = row.references.map(ref => {
    if (!isRecord(ref) || ref.kind !== "tool_target" || typeof ref.target !== "string") return ref;
    return { ...ref, target: project(ref.target) };
  });
  return { ...row, references };
}

function projectHistoricalReceipt(row: unknown): unknown {
  if (!isRecord(row)) return row;
  const history = coreToolHistoryProjection(row.capabilityId);
  return history ? projectHistoricalTargets(row, history.target) : row;
}

/** Never rewrite stored observations, free-form summaries or unknown legacy shapes. */
export function projectHistoricalExecutionResult(stored: unknown): unknown {
  if (!isRecord(stored)) return stored;
  const row = stored.representation === "original" || stored.representation === "compacted"
    ? visibleStoredReceipt(stored) : stored;
  if (row.representation === "compacted" && typeof row.summary === "string" && !row.adapterResult) {
    return projectHistoricalReceipt(row);
  }
  if (row.representation !== "original" || !isRecord(row.adapterResult)) return row;
  if (row.adapterResult.kind !== "registered_tool_execution_result_v1" &&
      row.adapterResult.kind !== "runtime_capability_rejection_v1") return row;
  const adapter = normalizeCapabilityAdapterResult(row.adapterResult);
  if (!adapter.ok || !isDeepStrictEqual(adapter.value, row.adapterResult)) return row;
  const visible = projectVisibleExecutionEvidence({ ...row, adapterResult: adapter.value });
  const { adapterResult } = visible;
  // Rejections before dispatch can also retain the selected targets.
  const result = adapterResult.kind === "registered_tool_execution_result_v1" ? adapterResult.result : undefined;
  const history = coreToolHistoryProjection(row.capabilityId, result?.tool);
  if (!history) return visible;
  return {
    ...projectHistoricalTargets(visible, history.target),
    adapterResult: {
      ...projectHistoricalTargets(adapterResult, history.target),
      ...(result ? { result: { ...result, content: history.content(result.content) } } : {}),
    },
  };
}

export function projectVisibleExecutionHistoryContent(message: SessionMessage): string {
  return projectExecutionHistoryContent(message, projectHistoricalExecutionResult);
}

export function projectVisibleSupervisorHistoryContent(message: SessionMessage): string {
  return projectExecutionHistoryContent(message, projectHistoricalReceipt, SUPERVISOR_TOOL_OBSERVATION_KIND);
}
