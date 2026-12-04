import { isDeepStrictEqual } from "node:util";
import type { CapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";

/** The text channels of a registered tool result, in the order they are shown. */
const EXECUTION_RESULT_TEXT_FIELDS = ["output", "stdout", "stderr"] as const;

export type ExecutionResultTextField = (typeof EXECUTION_RESULT_TEXT_FIELDS)[number];

/** The part of one oversized result's text that the result budget lets the agent see. */
export type ExecutionResultWindow = Readonly<{
  shownByField: Readonly<Partial<Record<ExecutionResultTextField, number>>>;
  shownCharacters: number;
  totalCharacters: number;
}>;

export const EXECUTION_RESULT_WINDOW_KIND = "runtime_result_window_v1" as const;

export function readExecutionResultTextFields(
  adapterResult: CapabilityAdapterResult | undefined,
): readonly Readonly<{ field: ExecutionResultTextField; text: string }>[] {
  if (adapterResult?.kind !== "registered_tool_execution_result_v1") return [];
  const result = adapterResult.result;
  return EXECUTION_RESULT_TEXT_FIELDS.flatMap((field) => {
    const text = result[field];
    return typeof text === "string" ? [{ field, text }] : [];
  });
}

/** Keeps the shown part of each text field. The canonical ledger result is not changed. */
export function projectWindowedAdapterResult(
  adapterResult: CapabilityAdapterResult,
  window: ExecutionResultWindow,
): CapabilityAdapterResult {
  if (adapterResult.kind !== "registered_tool_execution_result_v1") return adapterResult;
  const shownText = Object.fromEntries(
    readExecutionResultTextFields(adapterResult).map(({ field, text }) => [
      field,
      text.slice(0, window.shownByField[field] ?? text.length),
    ]),
  );
  return { ...adapterResult, result: { ...adapterResult.result, ...shownText } };
}

/** A mechanical account of the cut, placed inside the result the agent reads. */
export function buildExecutionResultWindowNotice(window: ExecutionResultWindow) {
  const shown = window.shownCharacters.toLocaleString("en-US");
  const total = window.totalCharacters.toLocaleString("en-US");
  return {
    kind: EXECUTION_RESULT_WINDOW_KIND,
    authority: "runtime_context_budget",
    presenceEffect: "passive_view_limit_not_failure_user_intent_or_next_action",
    notice: `Shown: characters 0–${shown} of ${total}. The rest was not shown because this result exceeds the result budget. It was not summarized. Request the remaining range if you need it.`,
  };
}

/**
 * A windowed result declares its window and differs from the exact result only by shorter text,
 * so a consumer that expects the exact result can recognize the view the agent was shown.
 */
export function isWindowedViewOfAdapterResult(
  view: Readonly<{ adapterResult?: unknown; presentation?: unknown }>,
  exact: unknown,
): boolean {
  if (readRecord(view.presentation)?.kind !== EXECUTION_RESULT_WINDOW_KIND) return false;
  const shown = readRecord(view.adapterResult);
  const shownResult = readRecord(shown?.result);
  if (!shown || !shownResult) return false;
  const exactTextFields = readExecutionResultTextFields(exact as CapabilityAdapterResult | undefined);
  if (!exactTextFields.every(({ field, text }) => isPrefixOf(shownResult[field], text))) return false;
  const exactText = Object.fromEntries(exactTextFields.map(({ field, text }) => [field, text]));
  return isDeepStrictEqual({ ...shown, result: { ...shownResult, ...exactText } }, exact);
}

function isPrefixOf(shown: unknown, text: string): boolean {
  return typeof shown === "string" && text.startsWith(shown);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
