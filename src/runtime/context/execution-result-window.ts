import { isDeepStrictEqual } from "node:util";
import type {
  CapabilityAdapterResult, CapabilityJsonObject, CapabilityJsonValue,
} from "../orchestration/capability-adapters/result.js";

/** The text channels of a registered tool result, in the order they are shown. */
export const EXECUTION_RESULT_TEXT_FIELDS = ["output", "stdout", "stderr"] as const;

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

/** Drop the event preview only when its complete text is already in the presented output. */
export function omitRepresentedExecutionOutputPreview(adapter: CapabilityAdapterResult): CapabilityAdapterResult {
  if (adapter.kind !== "registered_tool_execution_result_v1") return adapter;
  const { result } = adapter;
  const eventMeta = result.data?.eventMeta;
  if (!isMetadataObject(eventMeta)) return adapter;
  const preview = eventMeta.outputPreview;
  if (typeof preview !== "string" || preview.length === 0) return adapter;
  if (!result.output.includes(preview)) return adapter;
  const { outputPreview: _preview, ...remainingMeta } = eventMeta;
  return { ...adapter, result: { ...result, data: { ...result.data, eventMeta: remainingMeta } } };
}

function isMetadataObject(value: CapabilityJsonValue | undefined): value is CapabilityJsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Match either the complete result or the exact presentation with its represented preview omitted. */
export function matchesExecutionAdapterResultView(shown: unknown, expected: CapabilityAdapterResult): boolean {
  if (isDeepStrictEqual(shown, expected)) return true;
  const projected = omitRepresentedExecutionOutputPreview(expected);
  return projected !== expected && isDeepStrictEqual(shown, projected);
}

/** Sizes refer to the original stored fields. An empty projected string can represent a nonempty field. */
export function describeClippedExecutionFields(window: ExecutionResultWindow, exact: CapabilityAdapterResult | undefined) {
  return readExecutionResultTextFields(exact).flatMap(({ field, text }) => {
    const shown = window.shownByField[field] ?? text.length;
    return shown < text.length ? [{ field, shown, total: text.length }] : [];
  });
}

export function buildExecutionResultWindowNotice(window: ExecutionResultWindow, exact: CapabilityAdapterResult) {
  const shown = window.shownCharacters.toLocaleString("en-US");
  const total = window.totalCharacters.toLocaleString("en-US");
  return {
    kind: EXECUTION_RESULT_WINDOW_KIND,
    authority: "runtime_context_budget",
    presenceEffect: "passive_view_limit_not_failure_user_intent_or_next_action",
    clippedFields: describeClippedExecutionFields(window, exact),
    notice: `Shown: ${shown} of ${total} UTF-16 code units. For each clipped field, shown is its visible prefix length and total its stored length. A field with shown 0 and total greater than 0 was wholly omitted. Its content is unknown in this view.`,
  };
}

/**
 * Validate all fields against the original with the declared text prefixes. Preview eligibility
 * is based on those visible prefixes, including when the original contains additional text.
 */
export function isWindowedViewOfAdapterResult(
  view: Readonly<{ adapterResult?: unknown; presentation?: unknown }>,
  exact: CapabilityAdapterResult,
): boolean {
  if (readRecord(view.presentation)?.kind !== EXECUTION_RESULT_WINDOW_KIND) return false;
  if (exact.kind !== "registered_tool_execution_result_v1") return false;
  const shown = readRecord(view.adapterResult);
  const shownResult = readRecord(shown?.result);
  if (!shownResult) return false;
  const prefixes: Partial<Record<ExecutionResultTextField, string>> = {};
  for (const { field, text } of readExecutionResultTextFields(exact)) {
    const prefix = shownResult[field];
    if (typeof prefix !== "string" || !text.startsWith(prefix)) return false;
    prefixes[field] = prefix;
  }
  const expected = { ...exact, result: { ...exact.result, ...prefixes } };
  return matchesExecutionAdapterResultView(shown, expected);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
