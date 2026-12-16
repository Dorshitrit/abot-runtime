import type { PayloadSettledResult } from "../payload-settled-evidence.js";

type SelectedSource = Readonly<{ path: string; sourceText: string }>;
const rangeReference = "[exact text in execution_file_source_v1.sourceText]";

/** The selected range remains authoritative, including when older observations are compacted. */
export function presentFileEvidence(receipt: PayloadSettledResult, source?: SelectedSource) {
  if (!("adapterResult" in receipt)) return receipt;
  const adapter = receipt.adapterResult;
  if (source && adapter.kind === "registered_tool_execution_result_v1" &&
      receipt.outcome === "succeeded" && receipt.observedEffect === "observation" &&
      receipt.references?.length === 1 && receipt.references[0]?.target === source.path) {
    const output = linkSelectedRange(adapter.result.content, source.sourceText);
    if (output !== adapter.result.content) {
      return { ...receipt, adapterResult: { ...adapter, result: { ...adapter.result, content: output } } };
    }
  }
  return receipt;
}

/** Match one complete, unambiguous occurrence. Preserve the surrounding output verbatim. */
function linkSelectedRange(output: string, source: string): string {
  if (source.length <= rangeReference.length || output.includes(rangeReference)) return output;
  const start = output.indexOf(source);
  if (start < 0 || output.indexOf(source, start + 1) >= 0) return output;
  return output.slice(0, start) + rangeReference + output.slice(start + source.length);
}
