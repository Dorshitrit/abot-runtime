export const EXECUTION_LOOKUP_GUIDANCE = "Reuse supplied evidence. Look up missing details directly. Read broadly when full context matters. " +
  "For a missing personal fact, respect the user's source limits. If restricted, report those results and stop even on a miss. Otherwise try another likely private source. Check local folder listings before guessing keywords. Stop once answered or out of concrete leads.";

/** Decision-only policy; source evidence remains in its canonical context lane. */
export const EXECUTION_EVIDENCE_REUSE_INSTRUCTIONS = [
  "Work from the latest continuation checkpoint and established evidence.",
  "Reads cost context and may trigger compaction. Use the smallest lookup or range that covers the required check.",
  "Summaries preserve meaning but can lose exact text. Use a retained source or read only the missing part for exact wording. Select references explicitly to pass retained content forward. Never assume an operation reloads its target.",
  "Never guess values, infer absence from omissions or skip required verification to save calls.",
  "",
].join("\n");

export function appendExecutionEvidenceReuseInstructions(params: Readonly<{
  instructions: string;
  hasCapabilities: boolean;
}>): string {
  if (!params.hasCapabilities) return params.instructions;
  return [params.instructions, EXECUTION_EVIDENCE_REUSE_INSTRUCTIONS].join("\n\n");
}
