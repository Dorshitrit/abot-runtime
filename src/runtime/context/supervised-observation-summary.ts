import type { ModelStep } from "../../shared/model-steps.js";
import { projectObservationOutput } from "../orchestration/capability-adapters/observation-output.js";
import type { CapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import type { OperationSupervisionEvidenceReceipt } from "./operation-supervision-evidence.js";
import { projectSourceBoundSummaryDelta } from "./source-bound-summary-delta.js";

/** Only the verified same-call execution decision may receive these passive, plugin-issued inputs. */
export function projectSupervisedObservationSummary(
  receipt: OperationSupervisionEvidenceReceipt,
  adapter: CapabilityAdapterResult,
  consumer: ModelStep | undefined,
) {
  if (consumer !== "execution.decision" || receipt.outcome !== "succeeded") return;
  if (receipt.declaredEffect !== "observation" || receipt.observedEffect !== "observation") return;
  if (adapter.kind !== "registered_tool_execution_result_v1" || !adapter.result.ok) return;

  // Older receipts do not attest which values the next operation may need from the text.
  const references = adapter.operationInputReferences;
  if (!references?.length) return;
  const output = adapter.result.output;
  const original = receipt.summary;
  const summary = output === original
    ? "Summary is the exact verified tool output."
    : describeObservationCopy(output, original) ?? projectSourceBoundSummaryDelta(output, original);
  if (summary === undefined) return;
  const candidate = { summary, operationInputReferences: references };
  if (Buffer.byteLength(JSON.stringify(candidate)) >= Buffer.byteLength(JSON.stringify({ summary: original }))) return { summary: original };
  return candidate;
}

/** Re-run the producer's actual projection; only its exact result can stand for the receipt text. */
function describeObservationCopy(output: string, summary: string): string | undefined {
  if (projectObservationOutput(output).summary !== summary) return;
  const trimmed = output.trim();
  if (trimmed === summary) return "Summary is the verified tool output with outer whitespace trimmed.";
  // Keep the producer's explicit coverage/omission notice when its bounded preview is shared.
  const headerEnd = summary.indexOf("\n");
  if (headerEnd < 0) return;
  return summary.slice(0, headerEnd) + " See the preview at the start of the verified trimmed tool output.";
}
