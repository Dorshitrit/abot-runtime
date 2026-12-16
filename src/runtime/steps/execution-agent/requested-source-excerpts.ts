import type { SemanticCompactionCheckpoint, SemanticCompactionSource } from "../../context/semantic-compaction/contracts.js";
import type { RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import { allocateExecutionResultWindow, type ExecutionResultBudget } from "./capability-result-budget.js";

const MAX_ROW_CHARACTERS = 240;
const MAX_ROWS_PER_RESULT = 4;
const MAX_EXCERPT_CHARACTERS = 2048;

function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Recover complete, short labelled lines only from the prefix that was visible to this decision maker. */
function selectLines(requestTerms: string, execution: RoleCapabilityExecution, budget: ExecutionResultBudget) {
  const receipt = execution.exactResult;
  if (execution.status !== "settled" || execution.outcome !== "succeeded" ||
      receipt?.kind !== "registered_tool_execution_result_v1" || !receipt.result.ok) return [];
  const { content } = receipt.result;
  const shown = allocateExecutionResultWindow(execution, budget)?.shownByField.content ?? content.length;
  const complete = shown < content.length && content[shown] !== "\n"
    ? content.slice(0, shown).lastIndexOf("\n") + 1 : shown;
  const found = new Set<string>();
  for (const line of content.slice(0, complete).split(/\r?\n/)) {
    if (line.length > MAX_ROW_CHARACTERS) continue;
    const label = /^\s*([^:=\n]{1,80})\s*[:=]\s*\S/u.exec(line)?.[1];
    if (!label) continue;
    const terms = words(label);
    if (!terms.slice(1).some((word, i) => requestTerms.includes(` ${terms[i]} ${word} `))) continue;
    found.add(line);
    if (found.size === MAX_ROWS_PER_RESULT) break;
  }
  return [...found];
}

export function createRequestedSourceExcerpts(
  objective: string, scopeId: string, executions: readonly RoleCapabilityExecution[],
  sources: readonly SemanticCompactionSource[], budget: ExecutionResultBudget,
) {
  const terms = ` ${words(objective).join(" ")} `;
  const byRef = new Map(sources.map((source, index) => [source.sourceRef, { source, execution: executions[index]! }]));
  const lines = new Map<string, readonly string[]>();
  return (checkpoint: SemanticCompactionCheckpoint, visible: ReadonlySet<string>) => {
    const excerpts: { sourceRef: string; text: string }[] = [];
    if (checkpoint.scopeId !== scopeId) return excerpts;
    let remaining = MAX_EXCERPT_CHARACTERS;
    for (const { sourceRef, sourceFingerprint } of checkpoint.sourceDigests) {
      const origin = byRef.get(sourceRef);
      if (!origin || origin.source.sourceFingerprint !== sourceFingerprint || visible.has(origin.execution.executionId)) continue;
      let selected = lines.get(sourceRef);
      if (!selected) {
        selected = selectLines(terms, origin.execution, budget);
        lines.set(sourceRef, selected);
      }
      for (const text of selected) {
        const row = { sourceRef, text };
        const cost = JSON.stringify(row).length + 1;
        if (cost > remaining) continue;
        remaining -= cost;
        excerpts.push(row);
      }
    }
    return excerpts;
  };
}
