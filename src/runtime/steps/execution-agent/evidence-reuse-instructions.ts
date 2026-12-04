/** Decision-only policy; source evidence remains in its canonical context lane. */
export const EXECUTION_EVIDENCE_REUSE_INSTRUCTIONS = [
  "Use the latest supplied continuation checkpoint and settled evidence as your working memory. First establish what they already tell you about the next requested outcome. When that evidence is sufficient, continue the work; do not reread just to restore the original wording or the complete file after compaction.",
  "A read has real latency and token cost and can cause another compaction. Before selecting a repeated observation, identify the concrete fact still missing from the supplied evidence, or the relevant change that makes the evidence stale. Choose the smallest lookup or range that resolves that gap rather than collecting the same file again.",
  "Compacted summaries preserve meaning, not exact source text. When an operation requires exact source, use a retained reference or obtain the smallest missing observation. Only explicitly selected source references supply their retained content to a later operation; do not assume that an operation reloads its target automatically.",
  "Conserve reads without weakening grounding: never invent missing values, treat omissions as absence, ignore a relevant change, or skip required verification merely to save a call. If a necessary fact is genuinely missing, obtain it with a focused observation.",
  "",
].join("\n");

/** Names the budget by its limits field when the decision contract carries it, otherwise by its value. */
export function buildExecutionResultBudgetInstruction(budgetReference: string): string {
  return `Your context window is a scarce resource. ${budgetReference} is the most text one result can show you. Text beyond it is not shown to you. Request bounded parts that fit, and continue from where the previous part ended.`;
}

export function appendExecutionEvidenceReuseInstructions(params: Readonly<{
  instructions: string;
  hasCapabilities: boolean;
  resultBudgetReference?: string;
}>): string {
  if (!params.hasCapabilities) return params.instructions;
  return [
    params.instructions,
    EXECUTION_EVIDENCE_REUSE_INSTRUCTIONS,
    ...(params.resultBudgetReference ? [buildExecutionResultBudgetInstruction(params.resultBudgetReference)] : []),
  ].join("\n\n");
}
