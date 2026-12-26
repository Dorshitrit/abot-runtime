import { expect, test, vi } from "vitest";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import { canChangeChatMemory, type ChatMemoryChange } from "../long-term-memory/chat-change.js";
import type { LongTermMemoryRecord, LongTermMemoryRepository } from "../long-term-memory/contracts.js";
import { projectMemoryListItem } from "../long-term-memory/conversation-write.js";
import { applyChatMemoryChange } from "../long-term-memory/management/chat-change.js";
import { updateManagedMemory } from "../long-term-memory/management/mutations.js";
import type { LearningCandidateRecord } from "../long-term-memory/maturation/contracts.js";
import { parseMemorySnapshot } from "../long-term-memory/repository-state.js";

const timestamp = "2026-12-20T09:00:00.000Z";
const now = () => new Date(timestamp);
const saved: LongTermMemoryRecord = {
  id: "saved", content: "My bike is red.", tags: ["red"], createdAt: timestamp, updatedAt: timestamp,
  provenance: { kind: "manual", source: "management_api" }, automaticManagement: "protected",
  conversationWrite: { sessionId: "original", requestId: "save", action: "created" },
};
const other: LongTermMemoryRecord = {
  id: "other", content: "My bag is green.", tags: ["green"], createdAt: timestamp, updatedAt: timestamp,
  provenance: { kind: "manual", source: "web_ui" }, automaticManagement: "protected",
};
const changed = "My bike is blue.";
const vector = (memoryId: string) => ({ memoryId, modelFingerprint: "fixture", dimensions: 2, vector: [1, 0] });
const candidate = (id: string, content: string, replacementId?: string): LearningCandidateRecord => ({
  id, content, tags: [], revision: 1, score: 50, reason: "Tentative fact", certainty: "inferred",
  createdAt: timestamp, updatedAt: timestamp, lastReinforcedAt: timestamp, reconsiderAt: null,
  expiresAt: "2027-01-19T09:00:00.000Z", sources: [], embedding: vector(id),
  ...(replacementId ? { replacement: { id: replacementId, version: timestamp } } : {}),
});
const unrelated = candidate("independent", "My bike has red pedals.");
const otherEdit = candidate("other-edit", "My bag is red.", other.id);

async function fixture(record: LongTermMemoryRecord = saved) {
  const repository = createInMemoryLongTermMemoryRepository();
  const original = await repository.update(() => ({
    records: [record, other], vectors: [vector(record.id), vector(other.id)],
    learningCandidates: [
      candidate("same", saved.content), candidate("bound", "My bike is black.", record.id), unrelated, otherEdit,
    ],
  }));
  const embedding = { modelFingerprint: "fixture", dimensions: 2, vectors: [[0, 1]] };
  const embed = vi.fn(async () => embedding);
  const controller = new AbortController();
  const context = { sessionId: "new-session", requestId: "correction", abortSignal: controller.signal };
  const target = { id: record.id, expectedUpdatedAt: record.updatedAt, previousContent: record.content,
    requestId: context.requestId, sessionId: context.sessionId, toolPermissionMode: "full_plus" as const };
  const update: ChatMemoryChange = { ...target, action: "update", content: changed };
  const remove: ChatMemoryChange = { ...target, action: "delete" };
  const options = { repository, embeddings: { embed }, now, context };
  return { original, options, repository, embed, embedding, update, remove, controller };
}

test("two explicit corrections keep the chat lineage, replace vectors and remove stale tags and linked candidates", async () => {
  const f = await fixture();
  await f.repository.update(current => ({ ...current,
    learningCandidates: [...current.learningCandidates!, candidate("new-duplicate", changed)] }));
  await expect(applyChatMemoryChange({ ...f.options, change: f.update })).resolves.toBe("updated");
  const state = parseMemorySnapshot(JSON.parse(JSON.stringify(await f.repository.read())));
  const [updated] = state.records;
  expect(state.records).toHaveLength(2);
  expect(state.records[1]).toEqual(other);
  expect(updated).toMatchObject({ id: saved.id, createdAt: timestamp, content: changed, tags: [],
    automaticManagement: "protected", provenance: saved.provenance,
    conversationWrite: { sessionId: "new-session", requestId: "correction", action: "updated" } });
  expect(updated!.updatedAt).not.toBe(timestamp);
  expect(projectMemoryListItem(updated!).savedFromChat).toBe(true);
  expect(state.learningCandidates).toEqual([unrelated, otherEdit]);
  expect(state.vectors).toEqual([vector(other.id), { ...vector(saved.id), vector: [0, 1] }]);
  const context = { ...f.options.context, requestId: "second" };
  const change = { ...f.update, previousContent: changed, content: "My bike is yellow.",
    expectedUpdatedAt: updated!.updatedAt, requestId: context.requestId };
  await expect(applyChatMemoryChange({ ...f.options, context, change })).resolves.toBe("updated");
  const latest = await f.repository.read();
  expect(latest.records[0]).toMatchObject({ id: saved.id, content: change.content,
    conversationWrite: { requestId: "second", action: "updated" }, automaticManagement: "protected" });
  expect(latest.records[0]!.updatedAt).not.toBe(updated!.updatedAt);
  expect(f.embed).toHaveBeenCalledTimes(2);
});

test("a matching replacement bound to another memory survives a chat correction", async () => {
  const f = await fixture();
  const independent = candidate("other-target", changed, other.id);
  await f.repository.update(current => ({ ...current, learningCandidates: [independent] }));
  await applyChatMemoryChange({ ...f.options, change: f.update });
  expect((await f.repository.read()).learningCandidates).toEqual([independent]);
});

test("forget deletes only the bound chat memory, its vector and linked candidates without embedding", async () => {
  const f = await fixture();
  await expect(applyChatMemoryChange({ ...f.options, change: f.remove })).resolves.toBe("deleted");
  const after = await f.repository.read();
  expect(after.records).toEqual([other]);
  expect(after.vectors).toEqual([vector(other.id)]);
  expect(after.learningCandidates).toEqual([unrelated, otherEdit]);
  await expect(applyChatMemoryChange({ ...f.options, change: f.remove }))
    .rejects.toMatchObject({ code: "long_term_memory_management_not_found" });
  expect(await f.repository.read()).toEqual(after);
  expect(f.embed).not.toHaveBeenCalled();
});

const protectedRecords: [string, LongTermMemoryRecord][] = [
  ["manual UI", { ...saved, provenance: other.provenance }],
  ["unattributed API or manual edit", { ...saved, conversationWrite: undefined }],
  ["missing legacy protection", { ...saved, automaticManagement: undefined }],
  ["automatic permission", { ...saved, automaticManagement: "allowed" }],
  ["promoted and later confirmed", { ...saved, provenance: {
    kind: "passive_response", sourceSessionId: "original", sourceRequestId: "save",
  } }],
  ["broken attribution", { ...saved, conversationWrite: { sessionId: " ", requestId: "save", action: "created" } }],
];

test.each(protectedRecords)("protects %s from both operations", async (_kind, record) => {
  const f = await fixture(record);
  expect(canChangeChatMemory(record)).toBe(false);
  for (const change of [f.update, f.remove]) {
    await expect(applyChatMemoryChange({ ...f.options, change }))
      .rejects.toMatchObject({ code: "long_term_memory_management_conflict" });
  }
  expect(f.embed).not.toHaveBeenCalled();
  expect(await f.repository.read()).toEqual(f.original);
});

test("rejects stale, mismatched and unsafe changes before embedding or mutation", async () => {
  const f = await fixture();
  for (const change of [
    { ...f.remove, expectedUpdatedAt: "2026-01-01T12:00:00.000Z" },
    { ...f.update, previousContent: saved.content.toUpperCase() },
    { ...f.remove, sessionId: "another" }, { ...f.update, requestId: "foreign" },
    { ...f.update, content: "api_key=secret" }, { ...f.update, content: "a".repeat(4001) },
    { ...f.update, content: other.content.toUpperCase() }, { ...f.update, content: saved.content },
    { ...f.remove, content: "unexpected" }, { ...f.update, content: undefined },
    { ...f.update, content: "  " + saved.content + "  " },
  ]) {
    await expect(applyChatMemoryChange({ ...f.options, change })).rejects.toMatchObject({ name: "LongTermMemoryManagementError" });
  }
  expect(f.embed).not.toHaveBeenCalled();
  expect(await f.repository.read()).toEqual(f.original);
});

test("only Full+ can change a stored memory, even with a valid target", async () => {
  const f = await fixture();
  const change = JSON.parse(JSON.stringify({ ...f.remove, toolPermissionMode: "ask" }));
  await expect(applyChatMemoryChange({ ...f.options, change }))
    .rejects.toMatchObject({ code: "long_term_memory_management_input_invalid" });
  expect(await f.repository.read()).toEqual(f.original);
});

test("a non-unique target cannot authorize a change to either record", async () => {
  const f = await fixture();
  const before = await f.repository.update(current => ({ ...current, records: [saved, { ...other, id: saved.id }] }));
  for (const change of [f.remove, f.update]) {
    await expect(applyChatMemoryChange({ ...f.options, change }))
      .rejects.toMatchObject({ code: "long_term_memory_management_conflict" });
  }
  expect(await f.repository.read()).toEqual(before);
  expect(f.embed).not.toHaveBeenCalled();
});

test("a manual edit during embedding wins and removes the right to change memory in chat", async () => {
  const f = await fixture();
  f.embed.mockImplementationOnce(async () => {
    await updateManagedMemory({
      repository: f.repository, embeddings: { embed: async () => f.embedding }, now,
      input: { id: saved.id, expectedUpdatedAt: timestamp, content: "Manually revised.", tags: ["manual"],
        context: { abortSignal: f.controller.signal } },
    });
    return f.embedding;
  });
  await expect(applyChatMemoryChange({ ...f.options, change: f.update }))
    .rejects.toMatchObject({ code: "long_term_memory_management_conflict" });
  const [record] = (await f.repository.read()).records;
  expect(record).toMatchObject({ content: "Manually revised.", tags: ["manual"], automaticManagement: "protected" });
  expect(record).not.toHaveProperty("conversationWrite");
  expect(canChangeChatMemory(record!)).toBe(false);
});

test("delete checks the original writer again inside the commit even if version and text match", async () => {
  const f = await fixture();
  const replacement = { ...saved, conversationWrite: { ...saved.conversationWrite!, requestId: "different" } };
  const repository: LongTermMemoryRepository = {
    read: f.repository.read,
    async update(mutate) {
      await f.repository.update(current => ({ ...current, records: [replacement, other] }));
      return f.repository.update(mutate);
    },
  };
  await expect(applyChatMemoryChange({ ...f.options, repository, change: f.remove }))
    .rejects.toMatchObject({ code: "long_term_memory_management_conflict" });
  const state = await f.repository.read();
  expect(state.records).toEqual([replacement, other]);
  expect(state.learningCandidates).toEqual(f.original.learningCandidates);
  expect(state.vectors).toEqual(f.original.vectors);
});

test("a duplicate created during embedding cannot redirect the correction or change another record", async () => {
  const f = await fixture();
  const duplicate = { ...other, content: changed };
  f.embed.mockImplementationOnce(async () => {
    await f.repository.update(current => ({ ...current, records: [saved, duplicate] }));
    return f.embedding;
  });
  await expect(applyChatMemoryChange({ ...f.options, change: f.update }))
    .rejects.toMatchObject({ code: "long_term_memory_management_duplicate" });
  expect((await f.repository.read()).records).toEqual([saved, duplicate]);
  expect((await f.repository.read()).learningCandidates).toEqual(f.original.learningCandidates);
});

test("cancellation before the delete commit preserves the record, candidates and vector", async () => {
  const f = await fixture();
  const reason = new Error("cancelled");
  const repository: LongTermMemoryRepository = {
    read: f.repository.read,
    update(mutate) {
      f.controller.abort(reason);
      return f.repository.update(mutate);
    },
  };
  await expect(applyChatMemoryChange({ ...f.options, repository, change: f.remove })).rejects.toBe(reason);
  expect(await f.repository.read()).toEqual(f.original);
});

test("an embedding failure leaves the entire snapshot untouched", async () => {
  const f = await fixture();
  f.embed.mockRejectedValueOnce(new Error("provider unavailable"));
  await expect(applyChatMemoryChange({ ...f.options, change: f.update }))
    .rejects.toMatchObject({ code: "long_term_memory_unavailable" });
  expect(await f.repository.read()).toEqual(f.original);
});
