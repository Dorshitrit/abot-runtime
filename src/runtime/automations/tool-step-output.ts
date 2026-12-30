import { Buffer } from "node:buffer";
import type { AutomationToolStepOutcome } from "./tool-step-outcome.js";

function fitsArtifactBudget(value: unknown, maxBytes: number): boolean {
  return Buffer.byteLength(JSON.stringify(value), "utf8") <= maxBytes;
}

/** Streams are report evidence only. Bindings must see the original text and data. */
export function automationToolOutput(result: AutomationToolStepOutcome, maxBytes: number): unknown {
  if (result.kind !== "settled") return { kind: result.kind, code: result.code, message: result.message };
  const saved = {
    text: result.result.content,
    ...(result.result.data !== undefined ? { data: result.result.data } : {}),
    receipt: {
      ok: result.ok,
      ...(result.effect ? { effect: result.effect } : {}),
      ...(result.result.interruption ? { interruption: result.result.interruption } : {}),
      completionActions: result.completionActions,
      ...((result.errorCode ?? result.result.errorCode)
        ? { errorCode: result.errorCode ?? result.result.errorCode } : {}),
    },
  };
  const { stdout, stderr } = result.result;
  if (stdout === undefined && stderr === undefined) return saved;

  const withStreams = { ...saved, streams: { stdout, stderr } };
  if (maxBytes > 0 && fitsArtifactBudget(withStreams, maxBytes)) return withStreams;

  const omitted = { ...saved, streams: null };
  if (fitsArtifactBudget(omitted, maxBytes)) return omitted;
  // An absent action list reads as empty. Trading only an empty list for the
  // marker keeps the encoded receipt smaller than it was without streams.
  if (result.completionActions.length > 0) return saved;
  return { ...omitted, receipt: { ...saved.receipt, completionActions: undefined } };
}
