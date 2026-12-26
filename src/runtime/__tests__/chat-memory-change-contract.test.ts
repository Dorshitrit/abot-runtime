import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileLongTermMemoryRepository } from "../adapters/long-term-memory/file-repository.js";
import { createStableExecutionAgentDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { stableDecisionVariants, stableFormatOptions } from "./support/stable-decision-fixture.js";
import { expect, onTestFinished, test, vi } from "vitest";
import { toOllamaFormat } from "../../model-gateway/structured-output/projection.js";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import type { LongTermMemoryRecord } from "../long-term-memory/contracts.js";
import { chatChangeFields } from "../long-term-memory/conversation-authoring/chat-change.js";
import { prepareConversationMemoryAuthoring } from "../long-term-memory/conversation-authoring/context.js";
import { parseConversationMemoryCandidates } from "../long-term-memory/conversation-authoring/contract.js";
import { finalResponseMemory, scheduleFinalResponseMemory } from "../long-term-memory/finalization.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { createRootAuthoredResponseFormat } from "../orchestration/final-response/format.js";
import { MEMORY_RECORD } from "./support/memory-recall-runner.js";

const original: LongTermMemoryRecord = {
  ...MEMORY_RECORD, id: "a-chat", provenance: { kind: "manual", source: "management_api" },
  automaticManagement: "protected", conversationWrite: { sessionId: "first", requestId: "first-turn", action: "created" },
};
const manual: LongTermMemoryRecord = {
  ...original, id: "b-manual", content: "I prefer examples in Spanish.", conversationWrite: undefined,
};
const newFact = "I prefer four paragraphs for routine explanations.";
const independent = "I prefer afternoon meetings.";
const prompt = "Please forget my paragraph preference. I prefer afternoon meetings.";
const deletion = { action: "delete", target: "k1", requestQuote: prompt, content: null };
const emptySteering = { version: 0, updates: [] };
function proposal(content: string, sourceRef: string | null = null) {
  return { content, tags: [], score: 60, target: null, explicitlyRequested: sourceRef !== null, sourceRef,
    reason: "First mention of a lasting preference", reinforced: false };
}

async function fixture(text = prompt) {
  const repository = createInMemoryLongTermMemoryRepository();
  const binding = { dimensions: 2, modelFingerprint: "fixture" };
  await repository.update(() => ({
    records: [original, manual],
    vectors: [original, manual].map(record => ({ ...binding, memoryId: record.id, vector: [1, 0] })),
  }));
  const memory = createLongTermMemoryService({
    enabled: true, emitClientEvents: false, repository,
    embeddings: { embed: async ({ texts }) => ({ ...binding, vectors: texts.map(() => [1, 0]) }) },
  });
  onTestFinished(() => memory.retention!.stop());
  const request = { sessionId: "next", requestId: "turn", prompt: text, toolPermissionMode: "full_plus" as const,
    longTermMemory: memory, abortSignal: new AbortController().signal };
  const context = await prepareConversationMemoryAuthoring(request, emptySteering);
  const report = () => memory.getSessionMemoryReport!(request.sessionId);
  return { request, context, memory, repository, report };
}

test("only visible chat saves in interactive Full+ gain a separate field, never an automatic write target", async () => {
  const { context, request, memory } = await fixture();
  expect(context?.chatChangeRefs).toEqual(["k1"]);
  expect(context?.displayEntries.map(entry => entry.mutable)).toEqual([false, false]);
  expect(parseConversationMemoryCandidates([{ ...proposal(newFact), target: "k1" }], context)).toHaveLength(0);
  const schema = createRootAuthoredResponseFormat(1000, context);
  expect(JSON.stringify(toOllamaFormat(schema))).toContain('"memoryChange"');
  expect(JSON.stringify(schema)).not.toContain(original.id);
  const stable = createStableExecutionAgentDecisionFormat({ ...stableFormatOptions, memoryContext: context });
  const offered = stableDecisionVariants(stable.schema).filter(variant => variant.properties?.memoryChange);
  expect(offered).toHaveLength(1);
  expect(offered[0]!.properties!.action!.enum).toEqual(["respond"]);
  expect(offered[0]!.required).toEqual(expect.arrayContaining(["response", "memoryCandidates", "memoryChange"]));
  const automatic = await memory.learning!.prepare({ query: prompt, abortSignal: request.abortSignal });
  expect(automatic.entries.every(entry => !entry.chatChangeEligible && !entry.mutable)).toBe(true);
  for (const override of [
    { toolPermissionMode: "ask" as const }, { toolPermissionMode: "full_access" as const }, { sessionKind: "spark" as const },
    { scheduledExecution: { jobId: "job", runId: "run", title: "Title", scheduledAt: original.createdAt, triggerType: "schedule" as const } },
  ]) {
    const limited = await prepareConversationMemoryAuthoring({ ...request, ...override }, emptySteering);
    expect(chatChangeFields(limited)).toEqual({});
    const rejected = parseConversationMemoryCandidates([], limited, deletion);
    expect(rejected.memoryChange).toBeUndefined();
  }
});

test("invalid targets, mixed actions, extra authority and partial or stale quotes never fall back to creation", async () => {
  const { context, request } = await fixture();
  for (const invalid of [
    { target: "k2" }, { target: "k3" }, { target: original.id }, { action: "clear" },
    { content: newFact }, { action: "update" }, { action: "update", content: " " },
    { action: "update", content: "x".repeat(4001) }, { requestQuote: "forget my paragraph preference" },
    { requestQuote: "" }, { expectedUpdatedAt: original.updatedAt }, { id: original.id },
  ]) {
    const affected = invalid.target === "k2" ? manual.content : original.content;
    const fallback = [proposal(affected), ...(invalid.content ? [proposal(invalid.content)] : [])];
    const result = parseConversationMemoryCandidates(fallback, context, { ...deletion, ...invalid });
    expect(result.memoryChange).toBeUndefined();
    expect(result.rejectedExplicitSave).toBe(true);
    expect(result).toHaveLength(0);
  }
  const steered = await prepareConversationMemoryAuthoring(request, {
    version: 1, updates: [{ sequence: 1, steerId: "stop", text: "Keep everything as it is." }],
  });
  expect(parseConversationMemoryCandidates([], steered, deletion).memoryChange).toBeUndefined();
  const valid = parseConversationMemoryCandidates([], context, deletion);
  for (const override of [{ toolPermissionMode: "ask" as const }, { toolPermissionMode: "full_access" as const },
    { sessionId: "other" }, { requestId: "other" }]) {
    expect(finalResponseMemory({ ...request, ...override }, valid).memoryCandidates?.memoryChange).toBeUndefined();
  }
});

test.each(["k1", "k2", "unknown"])("rejected correction of %s isolates fallback saves from independent learning", async target => {
  const explicit = "I prefer dark mode.";
  const text = `Correct my paragraph preference. ${newFact} ${independent} Remember that ${explicit}`;
  const { request, context, memory, report, repository } = await fixture(text);
  const change = { action: "update", target, content: newFact, requestQuote: "Correct my paragraph preference." };
  const old = context?.targets.get(target);
  const candidates = parseConversationMemoryCandidates([
    ...(old ? [proposal(old.content.toUpperCase())] : []),
    proposal(newFact, context!.sources[0]!.ref), proposal(newFact.toUpperCase()),
    proposal(explicit, context!.sources[0]!.ref), proposal(independent),
  ], context, change);
  expect(candidates.memoryChange).toBeUndefined();
  expect(candidates.rejectedExplicitSave).toBe(true);
  expect(candidates.map(item => item.content)).toEqual([explicit, independent]);
  scheduleFinalResponseMemory({ ...request, service: memory, candidates });
  await vi.waitFor(async () => expect((await report()).pendingRequestIds).toEqual([]));
  expect((await report()).failedRequestIds).toEqual([request.requestId]);
  const snapshot = await repository.read();
  expect(snapshot.records).toEqual([original, manual, expect.objectContaining({ content: explicit })]);
  expect(snapshot.learningCandidates?.map(item => item.content)).toEqual([independent]);
});

test("an unidentifiable change or malformed envelope cannot authorize a fallback", async () => {
  const { context } = await fixture();
  for (const invalid of [
    false, {}, { ...deletion, target: "unknown" }, { ...deletion, action: "clear" },
    { ...deletion, action: "update" }, { ...deletion, action: "update", content: " " },
  ]) {
    const result = parseConversationMemoryCandidates([
      proposal(newFact), proposal(newFact, context!.sources[0]!.ref),
    ], context, invalid);
    expect(result).toHaveLength(0);
    expect(result.rejectedExplicitSave).toBe(true);
  }
  const missing = parseConversationMemoryCandidates(undefined, context, deletion);
  expect(missing.memoryChange).toBeUndefined();
  expect(missing.rejectedExplicitSave).toBe(true);
});

test("a tag or reason matching the affected text does not identify a duplicate fact", async () => {
  const { context } = await fixture();
  const update = { ...deletion, action: "update", content: newFact };
  const candidates = parseConversationMemoryCandidates([
    { ...proposal(independent), tags: [original.content] },
    { ...proposal("I prefer dark mode."), reason: newFact },
  ], context, update);
  expect(candidates.map(item => item.content)).toEqual([independent, "I prefer dark mode."]);
  expect(candidates.memoryChange?.action).toBe("update");
});

test.each(["update", "delete"] as const)("a chat %s cannot become another candidate, independent learning survives", async action => {
  const { request, context, memory, report, repository } = await fixture();
  const content = action === "update" ? newFact : null;
  const candidates = parseConversationMemoryCandidates([
    proposal(original.content.toUpperCase(), context!.sources[0]!.ref),
    proposal(original.content), ...(content ? [proposal(content)] : []), proposal(independent),
  ], context, { ...deletion, action, content });
  expect(candidates.map(item => item.content)).toEqual([independent]);
  scheduleFinalResponseMemory({ ...request, service: memory, candidates });
  await vi.waitFor(async () => expect((await report()).pendingRequestIds).toEqual([]));
  const result = await report();
  expect(result.failedRequestIds).toEqual([]);
  expect(result.deletedRequestIds ?? []).toEqual(action === "delete" ? [request.requestId] : []);
  expect((await memory.getSessionMemoryReport!("another")).deletedRequestIds).toBeUndefined();
  const snapshot = await repository.read();
  expect(snapshot.records.map(record => record.content)).toEqual(content ? [content, manual.content] : [manual.content]);
  expect(snapshot.learningCandidates?.map(record => record.content)).toEqual([independent]);
});

test("a manual edit after authoring fails the queued change without fallback or a deletion receipt", async () => {
  const { request, context, memory, report, repository } = await fixture();
  const candidates = parseConversationMemoryCandidates([proposal(original.content)], context, deletion);
  await memory.update({ context: request, id: original.id, content: newFact, tags: [], expectedUpdatedAt: original.updatedAt });
  const before = await repository.read();
  scheduleFinalResponseMemory({ ...request, service: memory, candidates });
  await vi.waitFor(async () => expect((await report()).failedRequestIds).toEqual([request.requestId]));
  expect((await report()).deletedRequestIds).toBeUndefined();
  expect(await repository.read()).toEqual(before);
  expect((await prepareConversationMemoryAuthoring(request, emptySteering))?.chatChangeRefs).toBeUndefined();
});

test("explicit save, correction and deletion persist across separate file repository owners", async () => {
  const path = await mkdtemp(join(tmpdir(), "abot-chat-memory-"));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  const first = "Remember that I prefer two paragraphs and afternoon meetings.";
  const update = "Change my paragraph preference to four paragraphs.";
  const remove = "Please forget my meeting preference.";
  async function turn(requestId: string, text: string, targetText?: string) {
    const repository = createFileLongTermMemoryRepository(path);
    const memory = createLongTermMemoryService({
      repository, enabled: true, emitClientEvents: false,
      embeddings: { embed: async ({ texts }) => ({ modelFingerprint: "fixture", dimensions: 2, vectors: texts.map(() => [1, 0]) }) },
    });
    try {
      const request = { sessionId: "chat-" + requestId, requestId, prompt: text, toolPermissionMode: "full_plus" as const,
        longTermMemory: memory, abortSignal: new AbortController().signal };
      const context = await prepareConversationMemoryAuthoring(request, emptySteering);
      const target = context?.chatChangeRefs?.find(ref => context.targets.get(ref)?.content === targetText);
      if (targetText) expect(target).toBeDefined();
      const proposals = target ? [] : [original.content, independent].map(content => proposal(content, context!.sources[0]!.ref));
      const change = target && { target, requestQuote: text,
        action: text === update ? "update" : "delete", content: text === update ? newFact : null };
      const candidates = parseConversationMemoryCandidates(proposals, context, change);
      // Exercise the JSON boundary between the request and the service owning persistence.
      const service = { ...memory, scheduleCandidates: (input: Parameters<typeof memory.scheduleCandidates>[0]) =>
        memory.scheduleCandidates(JSON.parse(JSON.stringify(input))) };
      scheduleFinalResponseMemory({ ...request, service, candidates });
      await vi.waitFor(async () => {
        const report = await memory.getSessionMemoryReport!(request.sessionId);
        expect(report.pendingRequestIds).toEqual([]);
        expect(report.failedRequestIds).toEqual([]);
      });
    } finally {
      await memory.retention!.stop();
    }
    return createFileLongTermMemoryRepository(path).read();
  }
  const initial = await turn("save", first);
  expect(initial.records).toHaveLength(2);
  const id = initial.records.find(record => record.content === original.content)!.id;
  const corrected = await turn("edit", update, original.content);
  expect(corrected.records).toHaveLength(2);
  expect(corrected.records.find(record => record.id === id)?.content).toBe(newFact);
  const final = await turn("forget", remove, independent);
  expect(final.records).toMatchObject([{ id, content: newFact, automaticManagement: "protected" }]);
  expect(final.vectors.map(vector => vector.memoryId)).toEqual([id]);
  expect(final.learningCandidates ?? []).toEqual([]);
});
