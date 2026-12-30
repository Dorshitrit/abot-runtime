import { CAPABILITY_RESULT_ENVELOPE_MAX_BYTES } from "../../capabilities/result-budget.js";
import type { AutomationJournalState } from "./storage-records.js";

/** Hard environment-wide bound while retained reports and replay inputs exist. */
export const MAX_AUTOMATION_RESULT_BYTES = 256 * 1024 * 1024;

export function remainingAutomationResultBytes(state: AutomationJournalState): number {
  return MAX_AUTOMATION_RESULT_BYTES - state.results.reduce((bytes, item) =>
    bytes + item.sizeBytes, 0);
}

export function requireAutomationResultCapacity(
  state: AutomationJournalState,
  newBytes: number,
): void {
  if (newBytes > remainingAutomationResultBytes(state))
    throw new Error("automation_artifact_budget_exhausted");
}

/** Reserve a tool envelope for each other unfinished step. Share only the
 * remainder with concurrent writers and final reports, never cap a receipt. */
function streamShare(bytes: number, steps: number, reports: number): number {
  if (steps < 1) return 0;
  const reserved = (steps - 1) * CAPABILITY_RESULT_ENVELOPE_MAX_BYTES;
  return Math.max(0, Math.floor((bytes - reserved) / (steps + reports)));
}

export function automationStreamBudget(
  state: AutomationJournalState,
  runId: string,
  runBytes: number,
  environmentBytes: number,
): number {
  let runSteps = 0;
  let allSteps = 0;
  let reports = 0;
  for (const execution of state.executions) {
    if (execution.terminalAt || execution.reportRef) continue;
    const steps = execution.nodes.filter(({ status }) =>
      status === "pending" || status === "ready" || status === "running").length;
    if (execution.id === runId) runSteps = steps;
    allSteps += steps;
    reports++;
  }
  return Math.min(streamShare(runBytes, runSteps, 1), streamShare(environmentBytes, allSteps, reports));
}
