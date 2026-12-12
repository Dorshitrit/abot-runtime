import type { ResolvedModelInvocation } from "../types.js";

export const CONCISE_LOCAL_REASONING = "Keep your internal reasoning concise. Focus on uncertainties that could change your next step. Once you have enough evidence and have completed the required checks, proceed. Keep the requested detail and format in your output.";

/** The provider reports the effective reasoning mode after its native constraints are applied. */
export function localReasoningInstructions(invocation: ResolvedModelInvocation, thinking: boolean): string[] {
  const instructions = (invocation.instructions ?? []).map(line => line.trim()).filter(Boolean);
  if (thinking && !instructions.includes(CONCISE_LOCAL_REASONING)) instructions.push(CONCISE_LOCAL_REASONING);
  return instructions;
}
