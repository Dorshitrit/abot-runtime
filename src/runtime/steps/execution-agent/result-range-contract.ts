import {
  EXECUTION_RESULT_TEXT_FIELDS,
  type ExecutionResultTextField,
} from "../../context/execution-result-window.js";
import type { ExecutionAgentDecision, ExecutionAgentDecisionValidationIssue } from "./contracts.js";
import { exactKeys, issue } from "./decision-validation.js";

export const READ_RESULT_LINES_ACTION = "read_result_lines";
export const SEARCH_RESULT_TEXT_ACTION = "search_result_text";
const RESULT_REF_MAX_LENGTH = 128;
const QUERY_MAX_LENGTH = 256;
const MAX_SEARCH_TERMS = 4;

export type ExecutionResultLineSelection = Readonly<{
  resultRef: string;
  field: ExecutionResultTextField;
  startLine: number;
  endLine: number;
}>;

export type ExecutionResultSearchSelection = Readonly<{ query: string | readonly string[] }>;

/** Only the requested evidence identifies a selection, independent of presentation fields. */
export function resultSelection(value: ExecutionResultLineSelection | ExecutionResultSearchSelection) {
  if ("query" in value) return { query: value.query };
  const { resultRef, field, startLine, endLine } = value;
  return { resultRef, field, startLine, endLine };
}

export function resultLineSelectionProperties() {
  return {
    resultRef: {
      type: "string", minLength: 1, maxLength: RESULT_REF_MAX_LENGTH,
      description: "Copy the saved result reference from this request's inventory or search matches.",
    },
    field: { type: "string", enum: [...EXECUTION_RESULT_TEXT_FIELDS] },
    startLine: { type: "integer", minimum: 0, description: "First line to read, starting at zero." },
    endLine: { type: "integer", minimum: 0, description: "Last line to include. For a single line, use startLine here." },
  };
}

export function resultTextSearchProperties() {
  const literal = { type: "string", minLength: 1, maxLength: QUERY_MAX_LENGTH, pattern: "^[^\\r\\n]+$" };
  return {
    query: {
      anyOf: [literal, { type: "array", items: literal, minItems: 1, maxItems: MAX_SEARCH_TERMS }],
      description: `Search all saved outputs for case-sensitive literals. Send up to ${MAX_SEARCH_TERMS} independent terms together (OR). queryIndexes start at zero. outputCoverage follows query order.`,
    },
  };
}

function isLiteral(value: unknown): value is string {
  if (typeof value !== "string" || !value.length || value.length > 2 * QUERY_MAX_LENGTH) return false;
  return !/[\r\n]/u.test(value) && [...value].length <= QUERY_MAX_LENGTH;
}

export function isRetainedTextSearchQuery(value: unknown): value is ExecutionResultSearchSelection["query"] {
  return Array.isArray(value)
    ? value.length > 0 && value.length <= MAX_SEARCH_TERMS && value.every(isLiteral)
    : isLiteral(value);
}

function isLineNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type LookupAction = typeof READ_RESULT_LINES_ACTION | typeof SEARCH_RESULT_TEXT_ACTION;

export function parseResultLookupDecision(
  action: LookupAction, record: Record<string, unknown>, offered: boolean,
  presentationKeys: readonly string[], issues: ExecutionAgentDecisionValidationIssue[],
): Extract<ExecutionAgentDecision, { action: LookupAction }> | undefined {
  if (!offered) {
    issues.push(issue("execution_result_lookup_unavailable", "decision.action", "No saved result lookup is offered here."));
    return undefined;
  }
  if (action === READ_RESULT_LINES_ACTION) {
    exactKeys(record, ["action", "resultRef", "field", "startLine", "endLine", ...presentationKeys], issues, "decision");
    const lines = parseResultLineSelection(record, issues);
    return lines && { action, ...lines };
  }
  exactKeys(record, ["action", "query", ...presentationKeys], issues, "decision");
  if (isRetainedTextSearchQuery(record.query)) return { action, query: record.query };
  issues.push(issue("execution_result_query_invalid", "decision.query",
    `Supply one literal or an array of up to ${MAX_SEARCH_TERMS}. Each must be 1–${QUERY_MAX_LENGTH} characters on one line.`));
  return undefined;
}

/** The reader resolves source references against this request's canonical receipts. */
function parseResultLineSelection(
  record: Record<string, unknown>,
  issues: ExecutionAgentDecisionValidationIssue[],
): ExecutionResultLineSelection | undefined {
  const { resultRef, startLine, endLine } = record;
  if (typeof resultRef !== "string" || !resultRef.length || resultRef.length > RESULT_REF_MAX_LENGTH) {
    issues.push(issue("execution_result_ref_invalid", "decision.resultRef", "Copy a saved result reference."));
    return undefined;
  }
  const field = EXECUTION_RESULT_TEXT_FIELDS.find((candidate) => candidate === record.field);
  if (!field) {
    issues.push(issue("execution_result_field_invalid", "decision.field", "Select a declared text field."));
    return undefined;
  }
  if (!isLineNumber(startLine)) {
    issues.push(issue("execution_result_start_line_invalid", "decision.startLine", "Use a nonnegative integer line number."));
    return undefined;
  }
  if (!isLineNumber(endLine) || endLine < startLine) {
    issues.push(issue("execution_result_end_line_invalid", "decision.endLine", "Use an integer line number at or after startLine."));
    return undefined;
  }
  return { resultRef, field, startLine, endLine };
}
