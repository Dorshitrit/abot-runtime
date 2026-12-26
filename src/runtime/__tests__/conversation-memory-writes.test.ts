import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createFileLongTermMemoryRepository } from "../adapters/long-term-memory/file-repository.js";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import { processMemoryCandidates } from "../long-term-memory/candidate-processing.js";
import type { LongTermMemoryRequestContext, MemoryCandidate } from "../long-term-memory/contracts.js";
import type { LearningKnowledgeEntry } from "../long-term-memory/maturation/contracts.js";
import { boundMemoryRecallResult } from "../long-term-memory/recall-result.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { projectWebMemoryRecord } from "../../web-ui/local-runtime/memory-management-response.js";

const now = () => new Date("2026-12-20T12:00:00.000Z");
const content = "Prefers concise explanations.";

function request(sessionId: string, requestId: string) {
  return { sessionId, requestId, abortSignal: new AbortController().signal };
}

function proposal(
  context: LongTermMemoryRequestContext,
  text = content,
  options: { explicit?: boolean; target?: LearningKnowledgeEntry } = {},
): MemoryCandidate {
  return {
    content: text, tags: [],
    assessment: {
      score: 95, reinforced: true, reason: "Stated by the user.",
      explicitlyRequested: options.explicit ?? true,
      target: options.target,
      evidence: {
        sourceSessionId: context.sessionId, sourceRequestId: context.requestId,
        observedAt: now().toISOString(),
        evidenceDigest: createHash("sha256").update(context.requestId).digest("hex"),
      },
    },
  };
}

function fixture(repository = createInMemoryLongTermMemoryRepository()) {
  const embed = vi.fn(async ({ texts }: { texts: readonly string[] }) => ({
    modelFingerprint: "test", dimensions: 2, vectors: texts.map(() => [1, 0]),
  }));
  const memory = createLongTermMemoryService({ repository, embeddings: { embed },
    enabled: true, emitClientEvents: false, now });
  onTestFinished(() => memory.retention!.stop());
  const save = (context: LongTermMemoryRequestContext, candidate: MemoryCandidate) =>
    memory.processCandidates({ context, candidates: [candidate] });
  return { repository, memory, save, list: memory.listSessionMemories!, embed };
}

describe("memory writes attributable to a reply", () => {
  it("does not let serialized management context attribute a manual create or edit to a reply", async () => {
    const { memory, list } = fixture();
    const owner = { sessionId: "chat", requestId: "reply" };
    const context = {
      ...owner, debugRequestId: owner.requestId, abortSignal: new AbortController().signal,
      conversation: owner, conversationWriteOwner: owner, conversationWrite: { ...owner, action: "created" },
    };
    const { record } = await memory.create({ content, tags: [], source: "management_api", context });
    expect(await list("chat")).toEqual([]);
    expect(projectWebMemoryRecord((await memory.list()).items[0]!)).not.toHaveProperty("savedFromChat");
    await memory.update({ context, id: record.id, expectedUpdatedAt: record.updatedAt,
      content: "New wording for the existing fact.", tags: [] });
    expect(await list("chat")).toEqual([]);
  });

  it("keeps the store readable and omits a malformed attribution on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "abot-memory-attribution-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const { memory, repository, list, save } = fixture(createFileLongTermMemoryRepository(root));
    const owner = request("chat", "one");
    await save(owner, proposal(owner));
    const snapshot = await repository.read();
    await writeFile(join(root, "memory.json"), JSON.stringify({
      ...snapshot,
      records: snapshot.records.map((record) => ({
        ...record, conversationWrite: { sessionId: "chat", requestId: "", action: "created" },
      })),
    }));
    expect(await list("chat")).toEqual([]);
    expect((await memory.list()).items).toMatchObject([{ content }]);
  });

  it("persists the current writer without leaking it through ordinary listing, search or recall", async () => {
    const root = await mkdtemp(join(tmpdir(), "abot-memory-writes-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const first = fixture(createFileLongTermMemoryRepository(root));
    const owner = request("session-a", "first");
    await first.save(owner, proposal(owner));
    const { list, save, memory } = fixture(createFileLongTermMemoryRepository(root));
    const second = request("session-b", "first");
    expect(await save(second, proposal(second))).toMatchObject({ duplicateCount: 1 });
    expect(await list(second.sessionId)).toEqual([]);
    const writes = await list(owner.sessionId);
    expect(writes).toMatchObject([{ content, position: 0,
      conversationWrite: { sessionId: "session-a", requestId: "first", action: "created" } }]);
    const query = { context: second, query: content };
    for (const result of [await memory.list(), await memory.search(query)]) {
      const item = result.items[0]!;
      expect(item).not.toHaveProperty("conversationWrite");
      const webRecord = projectWebMemoryRecord(JSON.parse(JSON.stringify(item)));
      expect(webRecord).toMatchObject({ origin: "management_api", savedFromChat: true });
      expect(webRecord).not.toHaveProperty("conversationWrite");
      expect(JSON.stringify(webRecord)).not.toContain(owner.sessionId);
    }
    const recalled = (await memory.retrieve(query)).records[0];
    expect(recalled).not.toHaveProperty("conversationWrite");
    expect(recalled).not.toHaveProperty("savedFromChat");
    const receipt = boundMemoryRecallResult({ available: true, records: writes });
    expect(receipt.records[0]).not.toHaveProperty("conversationWrite");
    await memory.delete({ id: writes[0]!.id });
    expect(await list(owner.sessionId)).toEqual([]);
  });

  it("removes the chat label when someone replaces a chat save through management", async () => {
    const { memory, save } = fixture();
    const context = request("one", "first");
    await save(context, proposal(context));
    const current = (await memory.list()).items[0]!;
    expect(current.savedFromChat).toBe(true);
    await memory.update({ context, id: current.id, expectedUpdatedAt: current.updatedAt,
      content: "Prefers short paragraphs.", tags: [] });
    expect((await memory.list()).items[0]).not.toHaveProperty("savedFromChat");
  });

  it("attributes only a promotion, moves attribution on an explicit rewrite and clears it after a manual edit", async () => {
    const { memory, save, list } = fixture();
    const first = request("one", "initial");
    const second = request("two", "confirmation");
    await save(first, proposal(first, content, { explicit: false }));
    expect(await list(first.sessionId)).toEqual([]);
    await save(second, proposal(second, content, { explicit: false }));
    expect(await list(first.sessionId)).toEqual([]);
    expect(await list(second.sessionId)).toMatchObject([{ content,
      conversationWrite: { requestId: second.requestId, action: "created" } }]);
    const target = (await memory.learning!.overview()).entries[0]!;
    const edit = request("other", "revision");
    const revision = "Prefers detailed written instructions.";
    await save(edit, proposal(edit, revision, { target }));
    expect(await list(second.sessionId)).toEqual([]);
    const updated = await list(edit.sessionId);
    expect(updated).toMatchObject([{ content: revision,
      conversationWrite: { requestId: edit.requestId, action: "updated" } }]);
    const manual = await memory.update({ context: edit, id: target.id,
      expectedUpdatedAt: updated[0]!.updatedAt, content: "Manually edited.", tags: [] });
    expect(manual.updated).toBe(true);
    expect(await list(edit.sessionId)).toEqual([]);
    expect(await list(second.sessionId)).toEqual([]);
  });

  it("preserves the old writer while a replacement is pending and transfers only when it matures", async () => {
    const { memory, save, list } = fixture();
    const first = request("chat", "propose");
    const second = request("chat", "promote");
    await save(first, proposal(first, content, { explicit: false }));
    await save(second, proposal(second, content, { explicit: false }));
    const target = (await memory.learning!.overview()).entries[0]!;
    const revision = "Prefers detailed explanations.";
    const edit = request("new", "first");
    await save(edit, proposal(edit, revision, { explicit: false, target }));
    expect(await list("chat")).toMatchObject([{ content }]);
    expect(await list("new")).toEqual([]);
    const confirmation = request("new", "confirm");
    await save(confirmation, proposal(confirmation, revision, { explicit: false }));
    expect(await list("chat")).toEqual([]);
    expect(await list("new")).toMatchObject([{ id: target.id, content: revision,
      conversationWrite: { requestId: confirmation.requestId, action: "updated" } }]);
  });

  it("uses one snapshot including matches beyond the global page limit and ignores old unbound records", async () => {
    const { repository, memory, list, save } = fixture();
    const owner = request("chat", "new");
    await repository.update((current) => ({ ...current,
      records: Array.from({ length: 501 }, (_, index) => ({
        id: String(index), content: "Older fact " + index, tags: [],
        provenance: { kind: "passive_response" as const, sourceSessionId: "chat", sourceRequestId: "old" },
        createdAt: now().toISOString(), updatedAt: now().toISOString(),
      })),
    }));
    await save(owner, proposal(owner));
    expect((await memory.list({ limit: 1000 })).items).toHaveLength(500);
    expect(await list(owner.sessionId)).toMatchObject([{ content, position: 501 }]);
    await memory.clear();
    expect(await list(owner.sessionId)).toEqual([]);
  });

  it("retains a partial success and isolates reporting errors when an explicit target disappears", async () => {
    const { memory, repository, list, save } = fixture();
    const before = request("chat", "earlier");
    await save(before, proposal(before, content, { explicit: false }));
    const target = (await memory.learning!.overview()).entries[0]!;
    await memory.deleteCandidate!({ id: target.id, revision: Number(target.version) });
    const context = request("chat", "reply");
    const other = "Writes in English.";
    const onExplicitSaveFailure = vi.fn(() => { throw new Error("Observer failed"); });
    const result = await processMemoryCandidates({
      repository, learning: memory.learning!, management: memory, context, now, onExplicitSaveFailure,
      candidates: [proposal(context, content, { target }), proposal(context, other)],
    });
    expect(result).toMatchObject({ available: false, acceptedCount: 1 });
    expect(onExplicitSaveFailure).toHaveBeenCalledOnce();
    expect(await list("chat")).toMatchObject([{ content: other, conversationWrite: { requestId: "reply" } }]);
  });

  it("neither fails nor reattributes an exact duplicate, but reports an entirely rejected explicit save", async () => {
    const { memory, repository, list, save } = fixture();
    const first = request("original", "first");
    await save(first, proposal(first));
    const context = request("duplicate", "second");
    const onExplicitSaveFailure = vi.fn();
    const options = { repository, management: memory, learning: memory.learning!, context, now, onExplicitSaveFailure };
    const repeated = proposal(context);
    const result = await processMemoryCandidates({ ...options, candidates: [repeated, repeated] });
    expect(result).toMatchObject({ available: true, duplicateCount: 2, acceptedCount: 0 });
    expect(onExplicitSaveFailure).not.toHaveBeenCalled();
    expect(await list("original")).toHaveLength(1);
    expect(await list("duplicate")).toEqual([]);
    await processMemoryCandidates({ ...options, candidates: [proposal(context, " ")] });
    expect(onExplicitSaveFailure).toHaveBeenCalledOnce();
  });

  it("distinguishes an explicit rejection from an unrelated automatic failure in a mixed batch", async () => {
    const { memory, repository, list } = fixture();
    const context = request("chat", "reply");
    const onExplicitSaveFailure = vi.fn();
    const automatic = proposal(context, "Likes blue.", { explicit: false });
    const options = { repository, management: memory, context, now, onExplicitSaveFailure };
    const result = await processMemoryCandidates({
      ...options, candidates: [proposal(context), automatic],
      learning: { ...memory.learning!, apply: async () => { throw new Error("Automatic learning failed"); } },
    });
    expect(result).toMatchObject({ available: false, acceptedCount: 1 });
    expect(await list("chat")).toMatchObject([{ content }]);
    expect(onExplicitSaveFailure).not.toHaveBeenCalled();
    const second = await processMemoryCandidates({
      ...options, learning: memory.learning!, candidates: [proposal(context, " "), automatic],
    });
    expect(second).toMatchObject({ available: true, acceptedCount: 1, rejectedCount: 1 });
    expect(onExplicitSaveFailure).toHaveBeenCalledOnce();
    expect(await list("chat")).toHaveLength(1);
  });
});
