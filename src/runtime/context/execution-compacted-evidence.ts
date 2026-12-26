import { visibleStoredReceipt } from "../orchestration/role-calls/legacy-result-receipt.js";
import { resolveExecutionEvidenceCheckpoint } from "./execution-compaction-checkpoint-selection.js";
import { isDeepStrictEqual } from "node:util";
import type { ResultContent } from "../../capabilities/result-content.js";
import { matchesStoredAdapterResult } from "../orchestration/capability-adapters/result.js";
import { type SemanticCompactionDigest } from "./semantic-compaction/contracts.js";
import type { RequestContextCompactionStore } from "./semantic-compaction/store.js";

type ExecutionEvidenceIdentity = Readonly<{
  executionId: string;
  callId: string;
  invocationAttempt: number;
  capabilityId: string;
  adapterResult: unknown;
  assessment?: Readonly<ResultContent>;
}>;

export type ExecutionCompactedSource = SemanticCompactionDigest &
  Readonly<{ executionId: string }>;

export type ExecutionCompactedSources = Readonly<{
  scopeId: string;
  sourceRevision: number;
  sources: readonly ExecutionCompactedSource[];
}>;

type ExecutionEvidenceProjection = Readonly<{
  requestId: string;
  prompt: string;
  objective: string;
  callId: string;
  store?: RequestContextCompactionStore;
  updates?: readonly Readonly<{ text: string }>[];
  sourceRevision?: number;
  results: readonly ExecutionEvidenceIdentity[];
}>;

/** Resolve only source digests; never transfer the root's continuation authority. */
export function resolveExecutionCompactedSources(
  params: ExecutionEvidenceProjection,
): ExecutionCompactedSources | undefined {
  const store = params.store;
  if (!store) return undefined;
  const checkpoint = resolveExecutionEvidenceCheckpoint(params);
  if (!checkpoint) return undefined;
  const digests = new Map(
    checkpoint.sourceDigests.map((digest) => [digest.sourceRef, digest]),
  );
  const sources: ExecutionCompactedSource[] = [];
  for (const result of params.results) {
    const digest = digests.get(`tool-result:${result.executionId}`);
    if (!digest) continue;
    if (result.callId !== checkpoint.callId) continue;
    const source = store.materializeSource(
      digest.sourceRef,
      digest.sourceFingerprint,
    );
    if (!source || !matchesCompactedExecutionResult(source.content, result))
      continue;
    sources.push(Object.freeze({ ...digest, executionId: result.executionId }));
  }
  if (sources.length === 0) return undefined;
  return Object.freeze({
    scopeId: checkpoint.scopeId,
    sourceRevision: checkpoint.sourceRevision,
    sources: Object.freeze(sources),
  });
}

export function matchesCompactedExecutionResult(
  content: string,
  result: ExecutionEvidenceIdentity,
): boolean {
  const message = readCompactionRecord(content);
  if (message?.role !== "tool") return false;
  if (message.toolCallId !== result.executionId) return false;
  if (message.attachments !== undefined) return false;
  const envelope = readCompactionRecord(message.content);
  if (envelope?.kind !== "runtime_execution_capability_result_v1") return false;
  if (envelope.invocationAttempt !== result.invocationAttempt) return false;
  const covered = compactionRecord(envelope.result);
  if (covered?.executionId !== result.executionId) return false;
  if (covered.capabilityId !== result.capabilityId) return false;
  return isDeepStrictEqual(covered.assessment, result.assessment) &&
    matchesStoredAdapterResult(visibleStoredReceipt(covered).adapterResult, result.adapterResult);
}

function readCompactionRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return compactionRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function compactionRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}
