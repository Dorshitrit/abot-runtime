import { isRecord } from "../../validation/strict-record.js";

/** Old ABot receipts repeated the retired label inside the generated fallback envelope.
 * Leave arbitrary plugin data, text and custom adapter payloads alone. */
export function visibleStoredReceipt<T extends Record<string, unknown>>(row: T): Omit<T, "observedEffect"> {
  if (!Object.hasOwn(row, "observedEffect")) return row;
  const { observedEffect, ...visible } = row;
  const adapter = row.adapterResult;
  if (!isRecord(adapter) || adapter.kind !== "generic_capability_result_v1") return visible;
  const payload = adapter.payload;
  if (!isRecord(payload) || payload.observedEffect !== observedEffect || payload.outcome !== row.outcome ||
      typeof payload.content !== "string" ||
      Object.keys(payload).some(key => !["outcome", "observedEffect", "content", "summary"].includes(key))) return visible;
  const { observedEffect: _old, ...text } = payload;
  return { ...visible, adapterResult: { ...adapter, payload: text } };
}
