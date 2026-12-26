import type { SemanticCompactionCheckpoint, SemanticCompactionSource } from "../../context/semantic-compaction/contracts.js";
import type { RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";

const MAX_ROW_CHARACTERS = 240;
const MAX_ROWS_PER_RESULT = 4;
const MAX_EXCERPT_CHARACTERS = 2048;

function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Recover complete, short labelled lines from the verified source. */
function selectLines(requestTerms: string, execution: RoleCapabilityExecution) {
  const receipt = execution.exactResult;
  if (execution.status !== "settled" || execution.outcome !== "succeeded" ||
      receipt?.kind !== "registered_tool_execution_result_v1" || !receipt.result.ok) return [];
  const { content } = receipt.result;
  const found = new Set<string>();
  // Scan lazily so a long receipt does not allocate a second array of every line.
  for (let start = 0; start < content.length;) {
    const newline = content.indexOf("\n", start);
    const end = newline < 0 ? content.length : newline;
    const line = content.slice(start, newline > start && content[end - 1] === "\r" ? end - 1 : end);
    start = end + 1;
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
  sources: readonly SemanticCompactionSource[],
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
        selected = selectLines(terms, origin.execution);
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
