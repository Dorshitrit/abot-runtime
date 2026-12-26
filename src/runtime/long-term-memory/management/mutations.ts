import { randomUUID } from "node:crypto";
import type { LearningCandidateRecord } from "../maturation/contracts.js";
import { normalizeMemoryText } from "../policies/normalization.js";
import { CONVERSATION_WRITE_OWNER, conversationWriteFields, withoutConversationWrite } from "../conversation-write.js";

import type {
  LongTermMemoryEmbeddingClient,
  LongTermMemoryRecord,
  LongTermMemoryRepository,
  MemoryClearResult,
  MemoryVectorIndexEntry,
} from "../contracts.js";
import type {
  LongTermMemoryManagementContext,
  MemoryCreateInput,
  MemoryCreateResult,
  MemoryDeleteInput,
  MemoryDeleteResult,
  MemoryUpdateInput,
  MemoryUpdateResult,
} from "./contracts.js";
import { LongTermMemoryManagementError } from "./errors.js";
import { clearMemoryRecords } from "./queries.js";
import {
  assertCandidateSupersessionCurrent,
  findExactMemoryDuplicate,
  normalizeMemoryId,
  prepareCreatedMemory,
  prepareUpdatedMemory,
} from "./validation.js";

type EmbeddingBatch = Awaited<
  ReturnType<LongTermMemoryEmbeddingClient["embed"]>
>;

export async function createManagedMemory(params: {
  repository: LongTermMemoryRepository;
  embeddings: LongTermMemoryEmbeddingClient;
  input: MemoryCreateInput;
  now?: () => Date;
  createId?: () => string;
}): Promise<MemoryCreateResult> {
  const prepared = prepareCreatedMemory(params.input);
  const initial = await params.repository.read();
  assertCandidateSupersessionCurrent(initial.learningCandidates ?? [], params.input.supersedesCandidate);
  const initialDuplicate = findExactMemoryDuplicate(
    initial.records,
    prepared.candidate.content,
  );
  if (initialDuplicate) {
    throw new LongTermMemoryManagementError(
      "long_term_memory_management_duplicate",
      { memoryId: initialDuplicate.id },
    );
  }
  const embedded = await embedContent({
    embeddings: params.embeddings,
    content: prepared.candidate.content,
    context: params.input.context,
  });
  const timestamp = readTimestamp(params.now);
  const id = normalizeMemoryId((params.createId ?? randomUUID)());
  const record = freezeMemoryRecord({
    id,
    content: prepared.candidate.content,
    tags: prepared.candidate.tags,
    provenance: Object.freeze({
      kind: "manual" as const,
      source: prepared.source,
    }),
    automaticManagement: "protected",
    ...conversationWriteFields(params.input.context[CONVERSATION_WRITE_OWNER], prepared.candidate.content),
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await params.repository.update((current) => {
    params.input.context.abortSignal.throwIfAborted();
    assertCandidateSupersessionCurrent(current.learningCandidates ?? [], params.input.supersedesCandidate);
    const duplicate = findExactMemoryDuplicate(current.records, record.content);
    if (duplicate) {
      throw new LongTermMemoryManagementError(
        "long_term_memory_management_duplicate",
        { memoryId: duplicate.id },
      );
    }
    if (current.records.some((existing) => existing.id === record.id)) {
      throw new LongTermMemoryManagementError(
        "long_term_memory_management_conflict",
        { memoryId: record.id },
      );
    }
    return {
      records: Object.freeze([...current.records, record]),
      learningCandidates: retainUnsupersededCandidates(current.learningCandidates ?? [], record.content,
        undefined, params.input.supersedesCandidate?.id),
      vectors: Object.freeze([
        ...current.vectors,
        createVectorEntry(record.id, embedded),
      ]),
    };
  });
  return Object.freeze({ record: withoutConversationWrite(record) });
}

export async function updateManagedMemory(params: {
  repository: LongTermMemoryRepository;
  embeddings: LongTermMemoryEmbeddingClient;
  input: MemoryUpdateInput;
  now?: () => Date;
}): Promise<MemoryUpdateResult> {
  const prepared = prepareUpdatedMemory(params.input);
  const initial = await findUpdateTarget(params.repository, prepared);
  const superseded = params.input.supersedesCandidate;
  if (superseded && params.input.context[CONVERSATION_WRITE_OWNER] && initial.automaticManagement !== "allowed") {
    // A duplicate save may consume its candidate. Even a change of case must not transfer manual ownership to chat.
    await params.repository.update(current => {
      params.input.context.abortSignal.throwIfAborted();
      const candidates = current.learningCandidates ?? [];
      assertCandidateSupersessionCurrent(candidates, superseded);
      const target = requireCurrentUpdateTarget(current.records, prepared);
      if (normalizeMemoryText(target.content) !== normalizeMemoryText(prepared.candidate.content))
        throw new LongTermMemoryManagementError("long_term_memory_management_conflict", { memoryId: target.id });
      return { records: current.records, vectors: current.vectors,
        learningCandidates: candidates.filter(candidate => candidate.id !== superseded.id) };
    });
    return Object.freeze({ record: withoutConversationWrite(initial), updated: false });
  }
  if (canSkipManagedMemoryUpdate(initial, prepared.candidate, params.input.supersedesCandidate)) {
    return Object.freeze({ record: withoutConversationWrite(initial), updated: false });
  }
  const contentChanged = initial.content !== prepared.candidate.content;
  const embedded = contentChanged
    ? await embedContent({
        embeddings: params.embeddings,
        content: prepared.candidate.content,
        context: params.input.context,
      })
    : undefined;
  let updatedRecord: LongTermMemoryRecord | undefined;
  await params.repository.update((current) => {
    params.input.context.abortSignal.throwIfAborted();
    assertCandidateSupersessionCurrent(current.learningCandidates ?? [], params.input.supersedesCandidate);
    const target = requireCurrentUpdateTarget(current.records, prepared);
    const duplicate = findExactMemoryDuplicate(
      current.records,
      prepared.candidate.content,
      target.id,
    );
    if (duplicate) {
      throw new LongTermMemoryManagementError(
        "long_term_memory_management_duplicate",
        { memoryId: duplicate.id },
      );
    }
    updatedRecord = freezeMemoryRecord({
      ...withoutConversationWrite(target),
      ...conversationWriteFields(params.input.context[CONVERSATION_WRITE_OWNER], prepared.candidate.content, target),
      content: prepared.candidate.content,
      tags: prepared.candidate.tags,
      automaticManagement: "protected",
      updatedAt: nextTimestamp(target.updatedAt, params.now),
    });
    return {
      learningCandidates: retainUnsupersededCandidates(current.learningCandidates ?? [], updatedRecord.content,
        target.id, params.input.supersedesCandidate?.id),
      records: Object.freeze(
        current.records.map((record) =>
          record.id === target.id ? updatedRecord! : record,
        ),
      ),
      vectors: embedded
        ? replaceMemoryVector(
            current.vectors,
            createVectorEntry(target.id, embedded),
          )
        : current.vectors,
    };
  });
  return Object.freeze({ record: withoutConversationWrite(updatedRecord!), updated: true });
}

export async function deleteManagedMemory(
  repository: LongTermMemoryRepository,
  input: MemoryDeleteInput,
): Promise<MemoryDeleteResult> {
  const id = normalizeMemoryId(input.id);
  const current = await repository.read();
  if (!current.records.some((record) => record.id === id)) {
    return Object.freeze({ deleted: false });
  }
  let deleted = false;
  await repository.update((snapshot) => {
    const containsTarget = snapshot.records.some((record) => record.id === id);
    if (!containsTarget) {
      return { records: snapshot.records, vectors: snapshot.vectors };
    }
    deleted = true;
    return {
      records: Object.freeze(
        snapshot.records.filter((record) => record.id !== id),
      ),
      vectors: Object.freeze(
        snapshot.vectors.filter((entry) => entry.memoryId !== id),
      ),
    };
  });
  return Object.freeze({ deleted });
}

export function clearManagedMemories(
  repository: LongTermMemoryRepository,
): Promise<MemoryClearResult> {
  return clearMemoryRecords(repository);
}

function retainUnsupersededCandidates(
  candidates: readonly LearningCandidateRecord[],
  content: string,
  editedMemoryId?: string,
  supersededCandidateId?: string,
): readonly LearningCandidateRecord[] {
  const key = normalizeMemoryText(content);
  return Object.freeze(candidates.filter((candidate) => {
    if (candidate.id === supersededCandidateId) return false;
    const duplicatesExplicitContent = normalizeMemoryText(candidate.content) === key;
    const replacesEditedMemory = editedMemoryId !== undefined && candidate.replacement?.id === editedMemoryId;
    return !duplicatesExplicitContent && !replacesEditedMemory;
  }));
}

async function findUpdateTarget(
  repository: LongTermMemoryRepository,
  prepared: Readonly<{ id: string; expectedUpdatedAt: string }>,
): Promise<LongTermMemoryRecord> {
  const snapshot = await repository.read();
  return requireCurrentUpdateTarget(snapshot.records, prepared);
}

function requireCurrentUpdateTarget(
  records: readonly LongTermMemoryRecord[],
  prepared: Readonly<{ id: string; expectedUpdatedAt: string }>,
): LongTermMemoryRecord {
  const target = records.find((record) => record.id === prepared.id);
  if (!target) {
    throw new LongTermMemoryManagementError(
      "long_term_memory_management_not_found",
      { memoryId: prepared.id },
    );
  }
  if (target.updatedAt !== prepared.expectedUpdatedAt) {
    throw new LongTermMemoryManagementError(
      "long_term_memory_management_conflict",
      { memoryId: prepared.id },
    );
  }
  return target;
}

function canSkipManagedMemoryUpdate(
  record: LongTermMemoryRecord,
  candidate: Readonly<{ content: string; tags: readonly string[] }>,
  supersedesCandidate: MemoryUpdateInput["supersedesCandidate"],
): boolean {
  if (supersedesCandidate) return false;
  if (record.automaticManagement !== "protected") return false;
  return (
    record.content === candidate.content &&
    record.tags.length === candidate.tags.length &&
    record.tags.every((tag, index) => tag === candidate.tags[index])
  );
}

async function embedContent(params: {
  embeddings: LongTermMemoryEmbeddingClient;
  content: string;
  context: LongTermMemoryManagementContext;
}): Promise<EmbeddingBatch> {
  params.context.abortSignal.throwIfAborted();
  const embedded = await params.embeddings.embed({
    texts: [params.content],
    abortSignal: params.context.abortSignal,
    ...(params.context.debugRequestId
      ? { debugRequestId: params.context.debugRequestId }
      : {}),
  });
  params.context.abortSignal.throwIfAborted();
  const vector = embedded.vectors[0];
  const validVector =
    embedded.vectors.length === 1 &&
    embedded.dimensions > 0 &&
    vector?.length === embedded.dimensions &&
    vector.every(Number.isFinite);
  if (!validVector || !embedded.modelFingerprint.trim()) {
    throw new Error("long_term_memory_embedding_response_invalid");
  }
  return embedded;
}

function createVectorEntry(
  memoryId: string,
  embedded: EmbeddingBatch,
): MemoryVectorIndexEntry {
  return Object.freeze({
    memoryId,
    modelFingerprint: embedded.modelFingerprint,
    dimensions: embedded.dimensions,
    vector: Object.freeze([...embedded.vectors[0]!]),
  });
}

function replaceMemoryVector(
  vectors: readonly MemoryVectorIndexEntry[],
  replacement: MemoryVectorIndexEntry,
): readonly MemoryVectorIndexEntry[] {
  return Object.freeze([
    ...vectors.filter((entry) => entry.memoryId !== replacement.memoryId),
    replacement,
  ]);
}

function readTimestamp(now: (() => Date) | undefined): string {
  return (now ?? (() => new Date()))().toISOString();
}

function nextTimestamp(
  previous: string,
  now: (() => Date) | undefined,
): string {
  const current = readTimestamp(now);
  if (Date.parse(current) > Date.parse(previous)) {
    return current;
  }
  return new Date(Date.parse(previous) + 1).toISOString();
}

function freezeMemoryRecord(
  record: LongTermMemoryRecord,
): LongTermMemoryRecord {
  return Object.freeze({
    ...record,
    tags: Object.freeze([...record.tags]),
    provenance: Object.freeze({ ...record.provenance }),
  });
}
