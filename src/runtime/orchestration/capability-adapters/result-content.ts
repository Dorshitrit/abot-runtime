import type { ResultContent } from "../../../capabilities/result-content.js";
export type { ResultContent } from "../../../capabilities/result-content.js";
import type { CapabilityAdapterResult } from "./result.js";
import { summarizeObservation } from "./observation-output.js";
import { ROLE_CALL_RESULT_MAX_LENGTH, ROLE_CAPABILITY_CONTENT_MAX_LENGTH } from "../role-calls/contracts.js";

type Text = Readonly<ResultContent>;
type Source = Readonly<{ exactResult?: CapabilityAdapterResult; assessment?: Text; receiptSource?: "assessment" }>;

/** Read producer text in place. Opaque custom payloads have no implied text. */
function primaryText(adapter?: CapabilityAdapterResult): Text | undefined {
  if (!adapter) return;
  if (adapter.kind === "registered_tool_execution_result_v1") return adapter.result;
  if (adapter.kind === "runtime_capability_rejection_v1") return { content: adapter.message };
  const payload = adapter.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const { content, summary } = payload as Record<string, unknown>;
  if (typeof content !== "string") return;
  return { content, ...(typeof summary === "string" ? { summary } : {}) };
}

/** Admission is the only place where independently supplied runtime text meets raw producer text. */
export function independentAssessment(
  adapter: CapabilityAdapterResult,
  input: Readonly<Partial<ResultContent>>,
): Text | undefined {
  if (input.content === undefined && input.summary === undefined) return;
  const primary = primaryText(adapter);
  const result = adapter.kind === "registered_tool_execution_result_v1" ? adapter.result : undefined;
  const owned = new Set([primary?.content, primary?.summary, result?.change?.content, result?.change?.summary, result?.error]);
  const content = owned.has(input.content) ? undefined : input.content;
  const summary = input.summary?.trim();
  const independent = summary && ![...owned].some(value => value?.trim() === summary);
  if (!content) return independent ? { content: summary } : undefined;
  if (!independent || summary === content.trim()) return { content };
  return { content, summary };
}

/** Select the owner before choosing between a preview and a full receipt. */
function receiptText(source: Source): string {
  const adapter = source.exactResult;
  const result = adapter?.kind === "registered_tool_execution_result_v1" ? adapter.result : undefined;
  const text = primaryText(adapter);
  if (source.receiptSource === "assessment" && source.assessment)
    return source.assessment.summary ?? source.assessment.content;
  if (result && !result.ok && result.error?.trim()) return result.error;
  if (text?.summary) return text.summary;
  if (text?.content.trim()) return text.content;
  if (result?.change) return result.change.summary ?? result.change.content;
  return "The capability returned no text.";
}

export function projectResultSummary(source: Source): string {
  return summarizeObservation(receiptText(source));
}

/** A reviewer can receive a bounded body with a distinct short description. */
export function projectResultReceipt(source: Source): Text {
  const adapter = source.exactResult;
  const result = adapter?.kind === "registered_tool_execution_result_v1" ? adapter.result : undefined;
  const text = primaryText(adapter);
  const description = receiptText(source);
  const assessment = source.assessment;
  const body = (assessment && (assessment.summary || source.receiptSource !== "assessment" ||
    assessment.content.length > ROLE_CALL_RESULT_MAX_LENGTH) ? assessment.content : undefined) ??
    result?.change?.content.trim() ??
    (text && text.content.length <= ROLE_CAPABILITY_CONTENT_MAX_LENGTH ? text.content : undefined);
  if (!body) return { content: summarizeObservation(description) };
  const content = boundedContent(body);
  return body.trim() === description.trim() ? { content } : { content, summary: summarizeObservation(description) };
}

function boundedContent(text: string): string {
  return text.length <= ROLE_CAPABILITY_CONTENT_MAX_LENGTH
    ? text
    : text.slice(0, ROLE_CAPABILITY_CONTENT_MAX_LENGTH - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

export function resultTextCounts(row: Readonly<{
  adapterResult?: CapabilityAdapterResult;
  assessment?: Text;
  summary?: string;
}>) {
  const adapter = row.adapterResult;
  const change = adapter?.kind === "registered_tool_execution_result_v1" ? adapter.result.change : undefined;
  let summaryChars = row.summary?.length ?? 0;
  let contentChars = 0;
  for (const text of [primaryText(adapter), change, row.assessment]) {
    summaryChars += text?.summary?.length ?? 0;
    contentChars += text?.content.length ?? 0;
  }
  return { summaryChars, contentChars };
}
