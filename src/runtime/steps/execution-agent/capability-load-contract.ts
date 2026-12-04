import { CAPABILITY_COUNT_MAX } from "../../orchestration/capability-adapters/index.js";
import type {
  ExecutionAgentDecisionPresentation,
  ExecutionAgentDecisionValidationIssue,
  ExecutionAgentLoadCapabilitiesDecision,
} from "./contracts.js";
import { issue } from "./decision-validation.js";

export const LOAD_CAPABILITIES_ACTION = "load_capabilities";

/**
 * Loadable capabilities are authorized but carry no full detail, so they are
 * distinct from each other and from every capability offered for invocation.
 */
export function prepareLoadableCapabilityIds(
  supplied: readonly string[] | undefined,
  offeredCapabilityIds: readonly string[],
): readonly string[] {
  if (supplied === undefined) return Object.freeze([]);
  const offered = new Set(offeredCapabilityIds);
  if (
    !Array.isArray(supplied) ||
    supplied.length > CAPABILITY_COUNT_MAX ||
    new Set(supplied).size !== supplied.length ||
    supplied.some((capabilityId) => typeof capabilityId !== "string" || offered.has(capabilityId))
  ) {
    throw new Error("execution_agent_loadable_capabilities_invalid");
  }
  return Object.freeze([...supplied]);
}

/** Load reports reach no kernel transition, so they carry no work-plan report. */
export function canCarryWorkPlanReport(action: unknown): boolean {
  return action !== LOAD_CAPABILITIES_ACTION;
}

export function loadCapabilitiesVariantProperties(
  loadableCapabilityIds: readonly string[],
): Record<string, unknown> {
  return {
    capabilityIds: {
      type: "array",
      minItems: 1,
      maxItems: loadableCapabilityIds.length,
      items: { type: "string", enum: [...loadableCapabilityIds] },
    },
  };
}

export function parseLoadCapabilitiesDecision(
  record: Record<string, unknown>,
  loadableCapabilityIds: readonly string[],
  presentation: ExecutionAgentDecisionPresentation,
  issues: ExecutionAgentDecisionValidationIssue[],
): ExecutionAgentLoadCapabilitiesDecision | undefined {
  if (loadableCapabilityIds.length === 0) {
    issues.push(issue(
      "execution_agent_capability_load_unavailable",
      "decision.action",
      "load_capabilities is available only while authorized capabilities are offered for loading.",
    ));
    return undefined;
  }
  const value = record.capabilityIds;
  if (!isDistinctTextArray(value) || value.some((capabilityId) => !loadableCapabilityIds.includes(capabilityId))) {
    issues.push(issue(
      "execution_agent_capability_load_invalid",
      "decision.capabilityIds",
      "capabilityIds must contain distinct capability IDs offered for loading.",
    ));
    return undefined;
  }
  return { action: LOAD_CAPABILITIES_ACTION, capabilityIds: Object.freeze([...value]), ...presentation };
}

function isDistinctTextArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (new Set(value).size !== value.length) return false;
  return value.every((entry) => typeof entry === "string");
}
