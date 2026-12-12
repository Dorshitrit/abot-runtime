import type { ChatMessage } from "../../../model-gateway/types.js";
import { readOperationSupervisionEvidenceBinding } from "../../context/operation-supervision-evidence-binding.js";
import type { SemanticCompactionCheckpoint } from "../../context/semantic-compaction/contracts.js";
import { projectRetainedRangeDigests, retainedRangeManifestExecutionIds, retainedRangeManifestSources } from "./result-range-manifest.js";

export type RetainedResultIndex = Readonly<{ message: ChatMessage; passive: boolean }>;

// Only the decision's own projected checkpoint can make a summary searchable.
const currentDigests = new WeakMap<ChatMessage, ReadonlyMap<string, string>>();
const SUMMARY_MATCH_LIMIT = 8;

export function searchRetainedSummaryRefs(
  catalog: ChatMessage | undefined, query: string,
): Readonly<{ resultRefs: readonly string[]; truncated: boolean }> {
  const resultRefs: string[] = [];
  const digests = catalog && currentDigests.get(catalog);
  const sources = catalog && retainedRangeManifestSources(catalog);
  if (query.length && digests && sources) {
    for (const source of sources) {
      if (!digests.get(source.executionId)?.includes(query)) continue;
      if (resultRefs.length === SUMMARY_MATCH_LIMIT) return { resultRefs, truncated: true };
      resultRefs.push(source.resultRef);
    }
  }
  return { resultRefs, truncated: false };
}

/** Pair this invocation's catalog with the exact receipt identities covered by its checkpoint. */
export function bindRetainedCheckpointIndex(
  index: RetainedResultIndex, checkpoint: SemanticCompactionCheckpoint, sourceFingerprints: ReadonlyMap<string, string>,
  messages: readonly ChatMessage[],
) {
  currentDigests.delete(index.message);
  if (!index.passive && !messages.includes(index.message)) return;
  const evidence = bindRetainedCheckpointDigests(index.message, checkpoint, sourceFingerprints, messages);
  if (!evidence) return;
  const message = projectRetainedRangeDigests(index.message, evidence.digests, index.passive);
  if (!message) return;
  if (!index.passive) currentDigests.set(index.message, evidence.digests);
  return { message, projectCarrier: evidence.projectCarrier };
}

export function bindRetainedCheckpointDigests(
  manifest: ChatMessage, checkpoint: SemanticCompactionCheckpoint, sourceFingerprints: ReadonlyMap<string, string>,
  messages: readonly ChatMessage[],
) {
  const executionIds = retainedRangeManifestExecutionIds(manifest);
  if (!executionIds) return;
  const covered = new Map<string, string>();
  const digests = new Map<string, string>();
  for (const row of checkpoint.sourceDigests) {
    if (!row.sourceRef.startsWith("tool-result:") || sourceFingerprints.get(row.sourceRef) !== row.sourceFingerprint) continue;
    const executionId = row.sourceRef.slice("tool-result:".length);
    if (!executionIds.has(executionId)) continue;
    covered.set(row.sourceRef, row.sourceFingerprint);
    digests.set(executionId, row.digest);
  }
  if (!covered.size) return;
  return {
    digests,
    projectCarrier: (carrier: ChatMessage) => projectRetainedCheckpointIndex(carrier, checkpoint, covered, messages),
  };
}

/** The EA owner supplies its bound checkpoint carrier, possibly after projecting digest excerpts. */
export function projectRetainedCheckpointIndex(
  carrier: ChatMessage,
  checkpoint: SemanticCompactionCheckpoint,
  searchableSourceFingerprints: ReadonlyMap<string, string>,
  messages: readonly ChatMessage[],
): ChatMessage {
  if (!searchableSourceFingerprints.size || carrier.role !== "user") return carrier;
  let record: Pick<SemanticCompactionCheckpoint, "kind" | "scopeId" | "callId" | "roleId" | "sourceRevision"> &
    { coveredSources?: typeof checkpoint.sourceDigests; continuation?: { evidenceRefs?: readonly string[] } };
  try { record = JSON.parse(carrier.content); } catch { return carrier; }
  const rows = record?.coveredSources;
  if (record?.kind !== checkpoint.kind || record.scopeId !== checkpoint.scopeId ||
      record.callId !== checkpoint.callId || record.roleId !== checkpoint.roleId || record.sourceRevision !== checkpoint.sourceRevision ||
      !Array.isArray(rows) || rows.length !== checkpoint.sourceDigests.length ||
      rows.some((row, index) => !row || row.sourceRef !== checkpoint.sourceDigests[index]!.sourceRef ||
        row.sourceFingerprint !== checkpoint.sourceDigests[index]!.sourceFingerprint)) return carrier;

  const pinned = new Set<string>();
  for (const ref of record.continuation?.evidenceRefs ?? []) {
    pinned.add(ref);
    pinned.add(`tool-result:${ref}`);
  }
  for (const message of messages) {
    const binding = readOperationSupervisionEvidenceBinding(message);
    if (!binding || binding.requestId !== checkpoint.requestId || binding.callId !== checkpoint.callId ||
        binding.roleId !== checkpoint.roleId || binding.sourceRevision < checkpoint.sourceRevision) continue;
    const capsule = JSON.parse(message.content);
    for (const entry of capsule.entries) {
      const evidence = entry.evidence;
      if (evidence.kind === "compacted_capability_result_reference" && evidence.scopeId === checkpoint.scopeId &&
          searchableSourceFingerprints.get(evidence.sourceRef) === evidence.sourceFingerprint) pinned.add(evidence.sourceRef);
    }
  }
  const coveredSources = rows.filter(row => searchableSourceFingerprints.get(row.sourceRef) !== row.sourceFingerprint ||
    pinned.has(row.sourceRef));
  if (coveredSources.length === rows.length) return carrier;
  return { ...carrier, content: JSON.stringify({ ...record, coveredSources }) };
}
