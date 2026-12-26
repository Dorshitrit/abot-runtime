import { isDeepStrictEqual } from "node:util";
import type {
  CapabilityAdapterResult, CapabilityJsonObject, CapabilityJsonValue,
} from "../orchestration/capability-adapters/result.js";

/** The text channels of a registered tool result, in the order they are shown. */
export const EXECUTION_RESULT_TEXT_FIELDS = ["content", "stdout", "stderr", "change"] as const;

export type ExecutionResultTextField = (typeof EXECUTION_RESULT_TEXT_FIELDS)[number];

function channelText(result: Readonly<Record<string, unknown>>, field: ExecutionResultTextField) {
  const text = field === "change" ? readRecord(result.change)?.content : result[field];
  return typeof text === "string" ? text : undefined;
}

export function readExecutionResultTextFields(
  adapterResult: CapabilityAdapterResult | undefined,
): readonly Readonly<{ field: ExecutionResultTextField; text: string }>[] {
  if (adapterResult?.kind !== "registered_tool_execution_result_v1") return [];
  const result = adapterResult.result;
  return EXECUTION_RESULT_TEXT_FIELDS.flatMap((field) => {
    const text = channelText(result, field);
    return text === undefined ? [] : [{ field, text }];
  });
}

/** Compare with a single visible channel, never with hidden text or unrelated metadata. */
export function omitRepresentedExecutionOutputPreview(adapter: CapabilityAdapterResult): CapabilityAdapterResult {
  if (adapter.kind !== "registered_tool_execution_result_v1") return adapter;
  const { result } = adapter;
  const eventMeta = result.data?.eventMeta;
  if (!isMetadataObject(eventMeta)) return adapter;
  const preview = eventMeta.outputPreview;
  if (typeof preview !== "string" || preview.length === 0) return adapter;
  if (!readExecutionResultTextFields(adapter).some(({ text }) => text.includes(preview))) return adapter;
  const { outputPreview: _preview, ...remainingMeta } = eventMeta;
  return { ...adapter, result: { ...result, data: { ...result.data, eventMeta: remainingMeta } } };
}

/** Event preview metadata remains intact in the stored result. */
export function projectVisibleExecutionEvidence<T extends {
  readonly adapterResult?: CapabilityAdapterResult;
}>(row: T) {
  const adapter = row.adapterResult;
  if (adapter?.kind !== "registered_tool_execution_result_v1") return row;
  const visible = omitRepresentedExecutionOutputPreview(adapter);
  return visible === adapter ? row : { ...row, adapterResult: visible };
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

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
