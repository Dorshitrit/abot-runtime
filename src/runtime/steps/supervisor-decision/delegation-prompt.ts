import { buildMemoryRecallDecisionInstructions } from "../memory-recall-prompt.js";
import type { SupervisorDelegateRoleId } from "./contracts.js";
import { buildSupervisorRoleGuidance, buildSupervisorDelegationGuidance } from "./role-guidance.js";
import { SUPERVISOR_HISTORY_INSTRUCTIONS } from "./history-instructions.js";

type DelegationInstructionOptions = Readonly<{
  allowedRoleIds: readonly SupervisorDelegateRoleId[];
  allowMemoryRecall?: boolean;
  hasMemoryRecallContext?: boolean;
  hasWorkerCapabilityCatalog?: boolean;
  fusedRouting?: boolean;
  gateRequiresProcedure?: boolean;
}>;

export function buildSupervisorDelegationInstructions(options: DelegationInstructionOptions): string {
  return [
    ...SUPERVISOR_HISTORY_INSTRUCTIONS,
    "Keep objective within the current request and follow-up. For a request to remember a fact, use the chosen destination or an available personal memory or notes store. If only general storage is offered, ask where to save before creating a new destination. If no relevant option is offered, recommend explaining the limitation. Respect exclusions everywhere.",
    buildRoutingChoiceInstruction(options),
    options.hasWorkerCapabilityCatalog
      ? "For Worker, set workerCapabilityScope.catalogGroupIds to the fewest sufficient exact group IDs in the brief. The brief shows options only. Worker chooses tools and controls. Omit scope for Planner, who assigns its own groups."
      : "Leave tool availability and choice to the execution role.",
    ...buildMemoryRecallDecisionInstructions(options.allowMemoryRecall === true, options.hasMemoryRecallContext),
    ...buildSupervisorRoleGuidance(options.allowedRoleIds),
    ...buildSupervisorDelegationGuidance(),
  ].join("\n");
}

function buildRoutingChoiceInstruction(options: DelegationInstructionOptions): string {
  if (options.fusedRouting && options.gateRequiresProcedure) {
    return [
      "Action is required. Decide how to carry out the request.",
      options.allowMemoryRecall
        ? "Use invoke_role to assign the work, or recall_memory first if needed."
        : "Use invoke_role to assign the work.",
      "Use respond only when you need clarification from the user to proceed. Put the question in responseRecommendation.",
    ].join(" ");
  }
  if (options.fusedRouting) return "Choose respond with a brief responseRecommendation for a direct answer or necessary clarification. Otherwise use an offered memory lookup yourself or assign a specific task to Worker or Planner. Skip the final answer and execution claims.";
  if (options.allowMemoryRecall) return "A procedure is required. Use the JSON schema to choose your own memory lookup or a specific task for Worker or Planner. A direct reply is unavailable here.";
  return "A procedure is required. Use the JSON schema to assign a specific task to Worker or Planner. A direct reply is unavailable here.";
}
