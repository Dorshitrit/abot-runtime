import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import type { ReferenceTextAction } from "../../capabilities/tool-availability.js";
import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import { EXECUTION_AGENT_DECISION_ACTIONS, type ExecutionAgentDecisionValidationIssue } from "./contracts.js";
import { exactKeys, issue } from "./decision-validation.js";

/** Bind an extension's shorthand to its own authorized operation, without discovering the operation itself. */
export function resolveReferenceOperation(
  action: ReferenceTextAction,
  authorized: readonly CapabilityDescriptor[],
  tools: readonly ToolAvailabilityEntry[] | undefined,
) {
  if (EXECUTION_AGENT_DECISION_ACTIONS.some(id => id === action.name) || action.name === "recall_memory") return;
  if (!tools?.some(tool => tool.toolName === action.toolName && tool.operationId === action.operationId)) return;
  return authorized.find(entry => entry.capabilityId === action.operationId && !entry.requiresPayloadAuthoringObjective);
}

export function referenceActionProperties(action: ReferenceTextAction) {
  return { [action.field]: { type: "string", maxLength: action.maxCharacters, description: action.description } };
}

export function bindReferenceAction(
  action: ReferenceTextAction,
  record: Record<string, unknown>,
  presentation: readonly string[],
  issues: ExecutionAgentDecisionValidationIssue[],
) {
  exactKeys(record, ["action", action.field, ...presentation], issues, "decision");
  if (issues.length) return;
  const text = record[action.field];
  if (typeof text !== "string" || text.length > action.maxCharacters * 2 || [...text].length > action.maxCharacters) {
    issues.push(issue("execution_agent_reference_text_invalid", "decision." + action.field,
      "Supply text up to " + action.maxCharacters + " characters."));
    return;
  }
  return { capabilityId: action.operationId, selectionControls: action.controls(text) };
}
