import type { SupervisorDelegateRoleId } from "./contracts.js";

const ROLE_GUIDANCE: Readonly<Record<SupervisorDelegateRoleId, string>> = {
  worker: "worker handles one independent external observation or effect. You MUST split complex work into smaller tasks. Never assign the entire complex task to one Worker. Give each Worker one outcome it can finish.",
  planner: "planner handles project orientation and task breakdown. You MUST use Planner before execution for complex work, even with one tool or one deliverable. This includes components, persistent deliverables or effects that must work together, and multi-step work requiring two or more different tools. Repeated use of one tool or a multi-part answer alone does not require Planner.",
  researcher: "researcher handles understanding, comparison, analysis and synthesis. It delegates fresh observations to Worker.",
  reviewer: "reviewer independently checks work. Runtime sets the target. Omit objective.",
};

export function buildSupervisorRoleGuidance(
  roles: readonly SupervisorDelegateRoleId[],
): readonly string[] {
  return roles.map((role) => ROLE_GUIDANCE[role]);
}

export function buildSupervisorDelegationGuidance(): readonly string[] {
  return [
    "Delegation",
    "Keep files under the exact project root. A software project named NAME uses NAME/ unless requested otherwise. Ask for usable artifacts there, never previews or source text alone.",
    "Children do not inherit the conversation. In objective, give the remaining external outcome, exact target with its project or folder, constraints and missing dependencies. Copy the exact paths, identifiers and facts the child needs from earlier results. Resolve vague references.",
    "Keep explicit requirements. Leave open choices to the child, including reasoning, steps, order, tools, layout, framework and implementation.",
    "Leave artifacts in place. Ask for contents, listings, transcripts or extra proof only if requested.",
    "Delegate without answering the user or claiming execution.",
    "Keep objective brief. State each detail once. Skip reasons and the child's plan. Finish the JSON immediately.",
  ];
}
