import { isDeepStrictEqual } from "node:util";
import { projectExecutionHistoryContent } from "../../../sessions/memory/execution-observation.js";
import type { SessionMessage } from "../../../sessions/types.js";
import { normalizeCapabilityAdapterResult } from "../../orchestration/capability-adapters/result.js";
import { isRecord } from "../../validation/strict-record.js";
import { projectVisibleExecutionEvidence } from "../execution-result-window.js";

/** Historical rows are persisted JSON. Preserve unknown, compacted and legacy shapes verbatim. */
export function projectHistoricalExecutionResult(row: unknown): unknown {
  if (!isRecord(row) || row.representation !== "original" ||
      !isRecord(row.adapterResult) || row.adapterResult.kind !== "registered_tool_execution_result_v1")
    return row;
  const adapter = normalizeCapabilityAdapterResult(row.adapterResult);
  if (!adapter.ok || !isDeepStrictEqual(adapter.value, row.adapterResult)) return row;
  return projectVisibleExecutionEvidence({ ...row, adapterResult: adapter.value });
}

export function projectVisibleExecutionHistoryContent(message: SessionMessage): string {
  return projectExecutionHistoryContent(message, projectHistoricalExecutionResult);
}
