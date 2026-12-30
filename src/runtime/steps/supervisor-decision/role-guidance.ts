import type { SupervisorDecisionRoleId } from "./contracts.js";

const ROLE_GUIDANCE: Readonly<Record<SupervisorDecisionRoleId, string>> = {
  worker: "Use invoke_role with worker for one external observation or effect it can finish. Keep inseparable operations together.",
  researcher: "researcher handles understanding, comparison, analysis and synthesis. It delegates fresh observations to Worker.",
};

export function buildSupervisorRoleGuidance(
  roles: readonly SupervisorDecisionRoleId[],
): readonly string[] {
  return roles.map((role) => ROLE_GUIDANCE[role]);
}

export function buildSupervisorPlanGuidance(capacity: number, followUp = false): readonly string[] {
  if (capacity === 0) return [];
  return [
    followUp
      ? "Decide from the remaining work only. For one missing effect use invoke_role with one Worker. Keep composing and delivering the same output together. Use create_plan only for several distinct steps still needed. If blocked without a feasible change, report the limitation."
      : "You MUST split complex work into ordered items with create_plan, even with one tool or one deliverable. Never assign the entire complex task to one Worker. A multi-part answer alone needs no plan.",
    "Start with prerequisites and include the requested final effect at its exact target. Give each item a short title and self-contained objective. Assign its own capability groups when offered.",
    "Runtime runs items in order and passes results forward, sometimes summarized. Each Worker sees its objective and earlier results, without the request or plan summary. Specify what later items need. Request verbatim output only when the user asks for it.",
  ];
}

export function buildSupervisorDelegationGuidance(followUp = false): readonly string[] {
  const objectiveGuidance = followUp
    ? "When retrying failed work, include what failed, the cause if known, and what must change. Leave the plan to the Worker."
    : "Skip reasons and the child's plan.";
  return [
    "Delegation",
    "Keep files under the exact project root. A software project named NAME uses NAME/ unless requested otherwise. Ask for usable artifacts there, never previews or source text alone.",
    "Children do not inherit the conversation. In each objective, give the exact outcome, target and constraints. Preserve required names, paths, identifiers, counts, formats, methods and facts. Resolve vague references.",
    "Leave unspecified steps, tools and implementation to each Worker.",
    "Leave artifacts in place. Ask for contents, listings, transcripts or extra proof only if requested.",
    "Delegate without answering the user or claiming execution.",
    `Keep objective brief. State each detail once. ${objectiveGuidance} Finish the JSON immediately.`,
  ];
}
