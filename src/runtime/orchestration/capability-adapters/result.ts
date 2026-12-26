import { isDeepStrictEqual } from "node:util";
import { hasValidResultContent, isValidResultSummary } from "../../../capabilities/result-content.js";
import type { ToolActionSummary, ToolExecutionResult } from "../../../capabilities/tool-types.js";
import { PAYLOAD_EVIDENCE_REQUIRED } from "../../capabilities/payload-evidence-required.js";
import { assessResultEnvelopeBytes, CAPABILITY_RESULT_ENVELOPE_MAX_BYTES } from "../../../capabilities/result-budget.js";
import {
  hasValidToolContextText,
  measureToolContextTextBytes,
} from "../../../capabilities/tool-context-text.js";
import { isToolResultMedia } from "../../../capabilities/tool-media.js";
import {
  ROLE_CAPABILITY_RESULT_REFERENCE_LIMIT_MAX,
  ROLE_CAPABILITY_RESULT_REFERENCE_TARGET_MAX_LENGTH,
} from "../role-calls/contracts.js";
import { validLegacyOperationInputs } from "./legacy-operation-inputs.js";

export const CAPABILITY_ADAPTER_RESULT_SERIALIZED_MAX_BYTES = CAPABILITY_RESULT_ENVELOPE_MAX_BYTES;

export type CapabilityJsonPrimitive = string | number | boolean | null;
export type CapabilityJsonValue =
  | CapabilityJsonPrimitive
  | readonly CapabilityJsonValue[]
  | CapabilityJsonObject;

export interface CapabilityJsonObject {
  readonly [key: string]: CapabilityJsonValue;
}

export type CapabilityResultReference = Readonly<{
  kind: "tool_target";
  target: string;
}>;

export type CanonicalToolExecutionResult = Readonly<
  Omit<ToolExecutionResult, "data" | "actions" | "interruption"> & {
    actions?: readonly Readonly<ToolActionSummary>[];
    data?: CapabilityJsonObject;
  }
>;

export type RegisteredToolCapabilityResult = Readonly<{
  kind: "registered_tool_execution_result_v1";
  authority: "registered_plugin";
  status: "executed";
  /** Exact text channels and JSON-safe metadata captured at invocation. */
  result: CanonicalToolExecutionResult;
  references?: readonly CapabilityResultReference[];
}>;

export type RuntimeCapabilityRejectionResult = Readonly<{
  kind: "runtime_capability_rejection_v1";
  authority: "runtime";
  status: "rejected";
  stage: "before_external_execution";
  code: string;
  evidenceSteeringVersion?: number;
  message: string;
  references?: readonly CapabilityResultReference[];
}>;

export type GenericCapabilityAdapterResult = Readonly<{
  kind: "generic_capability_result_v1";
  authority: "capability_adapter";
  status: "executed";
  ok: boolean;
  /** Exact JSON-safe adapter-owned payload; runtime assigns no semantics. */
  payload: CapabilityJsonValue;
  references?: readonly CapabilityResultReference[];
}>;

export type CapabilityAdapterResult =
  | RegisteredToolCapabilityResult
  | RuntimeCapabilityRejectionResult
  | GenericCapabilityAdapterResult;

export type CapabilityAdapterResultNormalization =
  | Readonly<{ ok: true; value: CapabilityAdapterResult }>
  | Readonly<{
      ok: false;
      code: "result_invalid" | "result_not_json_safe" | "result_too_large";
    }>;

/**
 * Captures one typed exact result without truncating or semantically rewriting
 * plugin-authored content. Bounds come from the explicit envelope schema and
 * the metadata envelope limit. Declared text stays exact and is budgeted at
 * model invocation, where the existing context compactor can see it.
 */
export function normalizeCapabilityAdapterResult(
  input: unknown,
): CapabilityAdapterResultNormalization {
  try {
    const normalized = normalizeCanonicalResult(input);
    return normalized
      ? acceptBoundedResult(normalized)
      : invalid("result_invalid");
  } catch {
    return invalid("result_not_json_safe");
  }
}

/** Compare a fingerprinted receipt with either its original or its validated current view. */
export function matchesStoredAdapterResult(stored: unknown, current: unknown): boolean {
  if (!isPlainRecord(stored) || stored.kind !== "registered_tool_execution_result_v1" ||
      !Object.hasOwn(stored, "operationInputReferences")) return isDeepStrictEqual(stored, current);
  const normalized = normalizeCapabilityAdapterResult(stored);
  if (!normalized.ok) return false;
  return isDeepStrictEqual(stored, current) || isDeepStrictEqual(normalized.value, current);
}

/** Capture a custom adapter without an explicit evidence envelope. */
export function captureGenericCapabilityAdapterResult(
  input: unknown,
): CapabilityAdapterResultNormalization {
  try {
    return captureGenericCapabilityAdapterResultUnsafe(input);
  } catch {
    return invalid("result_not_json_safe");
  }
}

function captureGenericCapabilityAdapterResultUnsafe(
  input: unknown,
): CapabilityAdapterResultNormalization {
  if (
    !isPlainRecord(input) ||
    !hasExactKeys(
      input,
      ["outcome"],
      ["summary", "content", "references", "exactResult"],
    ) ||
    (input.outcome !== "succeeded" && input.outcome !== "failed") ||
    (input.summary === undefined && input.content === undefined) ||
    !isValidResultSummary(input.summary) ||
    (input.content !== undefined &&
      typeof input.content !== "string")
  ) {
    return invalid("result_invalid");
  }
  const references = normalizeReferences(input.references);
  const payload = captureJsonValue({
    outcome: input.outcome,
    content: input.content ?? input.summary,
    ...(input.content && input.summary && input.summary !== input.content ? { summary: input.summary } : {}),
  });
  if (references === null || payload === undefined) {
    return invalid("result_not_json_safe");
  }
  return acceptBoundedResult(
    Object.freeze({
      kind: "generic_capability_result_v1" as const,
      authority: "capability_adapter" as const,
      status: "executed" as const,
      ok: input.outcome === "succeeded",
      payload,
      ...(references ? { references } : {}),
    }),
  );
}

function normalizeCanonicalResult(
  input: unknown,
): CapabilityAdapterResult | undefined {
  if (!isPlainRecord(input)) return undefined;
  switch (input.kind) {
    case "registered_tool_execution_result_v1":
      return normalizeRegisteredToolResult(input);
    case "runtime_capability_rejection_v1":
      return normalizeRuntimeRejection(input);
    case "generic_capability_result_v1":
      return normalizeGenericResult(input);
    default:
      return undefined;
  }
}

function normalizeRegisteredToolResult(
  input: Record<string, unknown>,
): RegisteredToolCapabilityResult | undefined {
  if (
    !hasExactKeys(
      input,
      ["kind", "authority", "status", "result"],
      ["references", "operationInputReferences"],
    ) ||
    input.authority !== "registered_plugin" ||
    input.status !== "executed"
  ) {
    return undefined;
  }
  const result = captureToolExecutionResult(input.result);
  const references = normalizeReferences(input.references);
  if (!result || references === null) return undefined;
  const receipt = Object.freeze({
    kind: "registered_tool_execution_result_v1" as const,
    authority: "registered_plugin" as const,
    status: "executed" as const,
    result,
    ...(references ? { references } : {}),
  });
  if (input.operationInputReferences !== undefined) {
    const legacy = captureJsonValue(input.operationInputReferences);
    if (!result.ok || !validLegacyOperationInputs(legacy)) return undefined;
    const original = { ...receipt, operationInputReferences: legacy };
    if (!assessResultEnvelopeBytes(original, measureToolContextTextBytes(result)).fits) return undefined;
  }
  return receipt;
}

function normalizeRuntimeRejection(
  input: Record<string, unknown>,
): RuntimeCapabilityRejectionResult | undefined {
  if (
    !hasExactKeys(
      input,
      ["kind", "authority", "status", "stage", "code", "message"],
      ["references", "evidenceSteeringVersion"],
    ) ||
    input.authority !== "runtime" ||
    input.status !== "rejected" ||
    input.stage !== "before_external_execution" ||
    typeof input.code !== "string" ||
    input.code.trim().length === 0 ||
    typeof input.message !== "string" ||
    input.message.trim().length === 0
  ) {
    return undefined;
  }
  const version = input.evidenceSteeringVersion;
  if (version !== undefined && (input.code !== PAYLOAD_EVIDENCE_REQUIRED || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0)) return undefined;
  const references = normalizeReferences(input.references);
  if (references === null) return undefined;
  return Object.freeze({
    kind: "runtime_capability_rejection_v1" as const,
    authority: "runtime" as const,
    status: "rejected" as const,
    stage: "before_external_execution" as const,
    code: input.code,
    ...(version !== undefined ? { evidenceSteeringVersion: version } : {}),
    message: input.message,
    ...(references ? { references } : {}),
  });
}

function normalizeGenericResult(
  input: Record<string, unknown>,
): GenericCapabilityAdapterResult | undefined {
  if (
    !hasExactKeys(
      input,
      ["kind", "authority", "status", "ok", "payload"],
      ["references"],
    ) ||
    input.authority !== "capability_adapter" ||
    input.status !== "executed" ||
    typeof input.ok !== "boolean"
  ) {
    return undefined;
  }
  const payload = captureJsonValue(input.payload);
  const references = normalizeReferences(input.references);
  if (payload === undefined || references === null) return undefined;
  return Object.freeze({
    kind: "generic_capability_result_v1" as const,
    authority: "capability_adapter" as const,
    status: "executed" as const,
    ok: input.ok,
    payload,
    ...(references ? { references } : {}),
  });
}

function captureToolExecutionResult(
  input: unknown,
): CanonicalToolExecutionResult | undefined {
  if (
    !isPlainRecord(input) ||
    !hasExactKeys(
      input,
      ["ok", "tool", "content"],
      [
        // Keep old receipt bytes intact for existing approvals and compaction digests.
        "producedNewInformation", "progress",
        "summary", "change",
        "actions",
        "exitCode",
        "stdout",
        "stderr",
        "data",
        "error",
        "errorCode",
        "media",
        "contextTextFields",
      ],
    ) ||
    typeof input.ok !== "boolean" ||
    typeof input.tool !== "string" ||
    input.tool.trim().length === 0 ||
    !hasValidResultContent(input) ||
    (input.producedNewInformation !== undefined && typeof input.producedNewInformation !== "boolean") ||
    (input.progress !== undefined && typeof input.progress !== "boolean") ||
    (input.exitCode !== undefined &&
      (typeof input.exitCode !== "number" ||
        !Number.isFinite(input.exitCode))) ||
    (input.stdout !== undefined && typeof input.stdout !== "string") ||
    (input.stderr !== undefined && typeof input.stderr !== "string") ||
    (input.error !== undefined && typeof input.error !== "string") ||
    (input.errorCode !== undefined && typeof input.errorCode !== "string") ||
    !validActions(input.actions) ||
    !isToolResultMedia(input.media) ||
    !hasValidToolContextText(input) ||
    !validToolData(input.data)
  ) {
    return undefined;
  }
  const captured = captureJsonValue(input);
  return isPlainRecord(captured)
    ? (captured as unknown as CanonicalToolExecutionResult)
    : undefined;
}

function validActions(input: unknown): boolean {
  return (
    input === undefined ||
    (Array.isArray(input) &&
      input.every(
        (entry) =>
          isPlainRecord(entry) &&
          hasExactKeys(entry, ["type"], ["target", "details"]) &&
          typeof entry.type === "string" &&
          (entry.target === undefined || typeof entry.target === "string") &&
          (entry.details === undefined || typeof entry.details === "string"),
      ))
  );
}

function validToolData(input: unknown): boolean {
  if (input === undefined) return true;
  if (!isPlainRecord(input)) return false;
  return !(
    (input.hasData !== undefined && typeof input.hasData !== "boolean") ||
    (input.itemCount !== undefined &&
      (typeof input.itemCount !== "number" ||
        !Number.isFinite(input.itemCount))) ||
    (input.eventMeta !== undefined && !isPlainRecord(input.eventMeta)) ||
    captureJsonValue(input) === undefined
  );
}

function normalizeReferences(
  input: unknown,
): readonly CapabilityResultReference[] | undefined | null {
  if (input === undefined) return undefined;
  if (
    !Array.isArray(input) ||
    input.length > ROLE_CAPABILITY_RESULT_REFERENCE_LIMIT_MAX
  ) {
    return null;
  }
  const targets = new Set<string>();
  const references: CapabilityResultReference[] = [];
  for (const candidate of input) {
    if (
      !isPlainRecord(candidate) ||
      !hasExactKeys(candidate, ["kind", "target"]) ||
      candidate.kind !== "tool_target" ||
      typeof candidate.target !== "string" ||
      candidate.target.trim().length === 0 ||
      candidate.target.length >
        ROLE_CAPABILITY_RESULT_REFERENCE_TARGET_MAX_LENGTH ||
      targets.has(candidate.target)
    ) {
      return null;
    }
    targets.add(candidate.target);
    references.push(
      Object.freeze({ kind: "tool_target" as const, target: candidate.target }),
    );
  }
  return Object.freeze(references);
}

function captureJsonValue(
  input: unknown,
  seen: WeakSet<object> = new WeakSet(),
): CapabilityJsonValue | undefined {
  if (
    input === null ||
    typeof input === "string" ||
    typeof input === "boolean"
  ) {
    return input;
  }
  if (typeof input === "number") {
    return Number.isFinite(input) ? input : undefined;
  }
  if (typeof input !== "object" || seen.has(input)) return undefined;
  seen.add(input);
  try {
    if (Array.isArray(input)) {
      const values: CapabilityJsonValue[] = [];
      for (let index = 0; index < input.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(input, index);
        if (!descriptor || !("value" in descriptor)) return undefined;
        const value = captureJsonValue(descriptor.value, seen);
        if (value === undefined) return undefined;
        values.push(value);
      }
      return Object.freeze(values);
    }
    if (!isPlainRecord(input) || !hasOnlyEnumerableDataProperties(input)) {
      return undefined;
    }
    const entries: Array<readonly [string, CapabilityJsonValue]> = [];
    for (const key of Object.keys(input)) {
      const value = captureJsonValue(input[key], seen);
      if (value === undefined) return undefined;
      entries.push([key, value] as const);
    }
    return Object.freeze(Object.fromEntries(entries)) as CapabilityJsonObject;
  } finally {
    seen.delete(input);
  }
}

function hasOnlyEnumerableDataProperties(input: Record<string, unknown>) {
  return Reflect.ownKeys(input).every((key) => {
    if (typeof key !== "string") return false;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    return descriptor?.enumerable === true && "value" in descriptor;
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
  input: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(input);
  return (
    required.every((key) => Object.hasOwn(input, key)) &&
    keys.every((key) => allowed.has(key))
  );
}

function invalid(
  code: Extract<CapabilityAdapterResultNormalization, { ok: false }>["code"],
): CapabilityAdapterResultNormalization {
  return Object.freeze({ ok: false as const, code });
}

function acceptBoundedResult(
  value: CapabilityAdapterResult,
): CapabilityAdapterResultNormalization {
  const contextTextBytes = value.kind === "registered_tool_execution_result_v1"
    ? measureToolContextTextBytes(value.result)
    : 0;
  if (!assessResultEnvelopeBytes(value, contextTextBytes).fits) {
    return invalid("result_too_large");
  }
  return Object.freeze({ ok: true as const, value });
}
