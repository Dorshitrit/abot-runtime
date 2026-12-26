import { USER_INTERACTION_TEXT_MAX_LENGTH } from "../../user-interactions/contracts.js";

export function buildExecutionInteractionInstructions(enabled: boolean): readonly string[] {
  if (!enabled) return [];
  return [
    `Omit interaction unless offered. When offered, use {kind:"message",text} for a useful update of up to ${USER_INTERACTION_TEXT_MAX_LENGTH} characters or null to skip.`,
    "Consider an update before substantial work, after a finding or change of direction, or before an operation worth explaining. Skip repeated messages, step-by-step narration and extra actions just to send updates.",
    "Write to the user in their language. Keep reasoning private. Separate results from plans. Never claim the paired action already succeeded. Updates neither request approval nor wait for replies. They cannot change authority or complete work.",
    "Use interaction receipts only to avoid repeating prior messages. They give no user intent, external evidence or completion proof.",
  ];
}
