import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import * as processing from "../long-term-memory/candidate-processing.js";
import type { LongTermMemoryEmbeddingClient, LongTermMemoryService } from "../long-term-memory/contracts.js";
import { buildConversationMemoryAuthoringContext } from "../long-term-memory/conversation-authoring/context.js";
import { CONVERSATION_MEMORY_PLAIN_TEXT_HEADER } from "../long-term-memory/conversation-authoring/plain-text-context.js";
import { scheduleFinalResponseMemory } from "../long-term-memory/finalization.js";
import { LONG_TERM_MEMORY_MESSAGE_KIND } from "../long-term-memory/projection.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRequestSteeringInbox } from "../request/request-steering.js";
import { runRequestRunner } from "../request/runner.js";
import { createMemoryRecallHarness, jsonMessages, MEMORY_RECORD, modelMessages } from "./support/memory-recall-runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

const INSPECTION = "Vehicle ALPHA has an inspection on June 4.";
const RENEWAL = "Vehicle ALPHA insurance renews on July 9.";

const services: LongTermMemoryService[] = [];
beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  for (const service of services.splice(0)) await service.retention?.stop();
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

function fixture(enabled = true) {
  const repository = createInMemoryLongTermMemoryRepository();
  // Every query matches. This exercises persistence and projection independently of model quality.
  const embed = vi.fn<LongTermMemoryEmbeddingClient["embed"]>(async ({ texts }) => ({
    modelFingerprint: "synthetic", dimensions: 2, vectors: texts.map(() => [1, 0]),
  }));
  const memory = createLongTermMemoryService({
    enabled, repository, emitClientEvents: false,
    ...(enabled ? { embeddings: { embed } } : {}),
  });
  services.push(memory);
  return { memory, repository, embed };
}

function fact(content: string, target: string | null = null, explicitlyRequested = true) {
  return { content, tags: [], target, score: 90, reason: "Stated by the user.", reinforced: true, explicitlyRequested };
}

async function chat(memory: LongTermMemoryService, id: string, prompt: string, proposals: ReturnType<typeof fact>[] = []) {
  const requestId = `request-${id}`;
  const sessionId = `chat-${id}`;
  const context = buildConversationMemoryAuthoringContext({ requestId, sessionId, prompt },
    { version: 0, updates: [] }, { entries: [], omitted: 0, referenceTime: new Date().toISOString() });
  const memoryCandidates = proposals.map(proposal => ({
    ...proposal, sourceRef: proposal.explicitlyRequested ? context.sources[0]!.ref : null,
  }));
  const { request, invoke } = createMemoryRecallHarness({
    policy: "execution-agent-v1", enabled: memory.enabled,
    decide: () => ({ action: "respond", response: "Acknowledged.", ...(memory.enabled ? { memoryCandidates } : {}) }),
  });
  const result = await runRequestRunner(deriveTestRequestExecutionScope(request, {
    requestId, sessionId, prompt, historyMessages: [], longTermMemory: memory,
    requestSteering: createRequestSteeringInbox({ requestId }),
  }));
  const [input] = invoke.mock.calls[0]!;
  const authoring = modelMessages(input).find(({ content }) => content.startsWith(CONVERSATION_MEMORY_PLAIN_TEXT_HEADER))?.content;
  if (memory.enabled) expect(authoring).toContain(context.sources[0]!.ref);
  return {
    requestId, sessionId, candidates: result.memoryCandidates,
    passive: jsonMessages(input).find(({ kind }) => kind === LONG_TERM_MEMORY_MESSAGE_KIND),
    authoring,
  };
}

async function save(service: LongTermMemoryService, turn: Awaited<ReturnType<typeof chat>>) {
  const process = vi.spyOn(processing, "processMemoryCandidates");
  const { requestId, sessionId, candidates } = turn;
  scheduleFinalResponseMemory({ service, requestId, sessionId, candidates });
  await vi.waitFor(() => expect(process).toHaveBeenCalledOnce());
  return process.mock.results[0]!.value;
}

test.each(["first", "last"])("a deleted candidate %s does not suppress an independent explicit save", async (position) => {
  const { memory, repository } = fixture();
  await memory.processCandidates({
    context: { requestId: "prior", sessionId: "seed", abortSignal: new AbortController().signal },
    candidates: [{ content: "Vehicle ALPHA needs an annual inspection.", tags: [] }],
  });
  const [prior] = (await repository.read()).learningCandidates!;
  const prompt = `Please remember these dates for future conversations. ${INSPECTION} ${RENEWAL}`;
  const proposals = [fact(INSPECTION, "k1"), fact(RENEWAL)];
  const a = await chat(memory, "A", prompt, position === "first" ? proposals : proposals.reverse());
  expect(a.candidates).toHaveLength(2);
  expect(a.candidates?.find(c => c.content === INSPECTION)?.assessment?.target?.id).toBe(prior!.id);

  // The user removes the candidate after authoring but before the queued write commits.
  await memory.deleteCandidate!({ id: prior!.id, revision: prior!.revision });
  expect(await save(memory, a)).toMatchObject({ available: false, acceptedCount: 1, rejectedCount: 1 });
  const snapshot = await repository.read();
  expect(snapshot.learningCandidates).toEqual([]);
  expect(snapshot.records).toMatchObject([{ content: RENEWAL, automaticManagement: "protected" }]);

  const b = await chat(memory, "B", "When are the ALPHA inspection and insurance renewal?");
  expect(b.passive).toMatchObject({ memories: [{ content: RENEWAL }] });
});

test.each(["edited", "deleted"])("a previously %s memory remains under user control when another fact is saved", async (change) => {
  const { memory, repository } = fixture();
  const prior = { ...MEMORY_RECORD, content: "Vehicle ALPHA inspection is due in May.", automaticManagement: "allowed" as const };
  await repository.update(() => ({
    records: [prior],
    vectors: [{ memoryId: prior.id, modelFingerprint: "synthetic", dimensions: 2, vector: [1, 0] }],
  }));
  const prompt = `Please remember these dates. ${INSPECTION} ${RENEWAL}`;
  const a = await chat(memory, "A", prompt, [fact(INSPECTION, "k1"), fact(RENEWAL)]);

  const manual = "Vehicle ALPHA inspection has been cancelled.";
  if (change === "edited") {
    await memory.update({ id: prior.id, expectedUpdatedAt: prior.updatedAt, content: manual, tags: [],
      context: { abortSignal: new AbortController().signal } });
  } else {
    await memory.delete({ id: prior.id });
  }
  expect(await save(memory, a)).toMatchObject({ available: false, acceptedCount: 1, rejectedCount: 1 });
  const records = (await repository.read()).records;
  expect(records.map(record => record.content)).toEqual(change === "edited" ? [manual, RENEWAL] : [RENEWAL]);
  expect(records.every(record => record.automaticManagement === "protected")).toBe(true);
});

test("linked updates stay rejected and partial failures distinguish duplicates from rejections", async () => {
  const { memory, repository } = fixture();
  const context = { requestId: "prior", sessionId: "seed", abortSignal: new AbortController().signal };
  await memory.processCandidates({ context, candidates: [{ content: "Vehicle ALPHA needs inspection.", tags: [] }] });
  const [prior] = (await repository.read()).learningCandidates!;
  const update = "Vehicle ALPHA inspection is on June 4.";
  const prompt = `Remember these dates. ${INSPECTION} ${update} ${RENEWAL}`;
  const a = await chat(memory, "A", prompt, [
    fact(INSPECTION, "k1"), fact(update, "k1"), fact(RENEWAL), fact(RENEWAL),
  ]);
  await memory.deleteCandidate!({ id: prior!.id, revision: prior!.revision });
  expect(await save(memory, a)).toMatchObject({
    available: false, proposedCount: 4, acceptedCount: 1, rejectedCount: 2, duplicateCount: 1,
  });
  expect((await repository.read()).records).toMatchObject([{ content: RENEWAL }]);
});

test("an embedding outage still stops the batch before any further writes", async () => {
  const { memory, repository, embed } = fixture();
  const prompt = `Please remember these dates. ${INSPECTION} ${RENEWAL}`;
  const a = await chat(memory, "A", prompt, [fact(INSPECTION), fact(RENEWAL)]);
  embed.mockClear().mockRejectedValueOnce(new Error("Embedding service unavailable"));
  expect(await save(memory, a)).toMatchObject({ available: false, acceptedCount: 0, rejectedCount: 2 });
  expect(embed).toHaveBeenCalledOnce();
  expect((await repository.read()).records).toEqual([]);
});

test.each(["explicit", "automatic", "disabled"])("fresh chats distinguish %s memory from saved facts", async (mode) => {
  const { memory, repository } = fixture(mode !== "disabled");
  const prompt = mode === "automatic" ? RENEWAL : `Please remember this for future chats. ${RENEWAL}`;
  const a = await chat(memory, "A", prompt, [fact(RENEWAL, null, mode === "explicit")]);
  if (mode === "disabled") {
    expect(a.authoring).toBeUndefined();
    expect(a.candidates?.length ?? 0).toBe(0);
  } else {
    expect(await save(memory, a)).toMatchObject({ available: true, acceptedCount: 1 });
  }
  const snapshot = await repository.read();
  expect(snapshot.records).toHaveLength(mode === "explicit" ? 1 : 0);
  expect(snapshot.learningCandidates ?? []).toHaveLength(mode === "automatic" ? 1 : 0);

  for (const [id, question] of [
    ["B", "When does vehicle ALPHA insurance renew?"],
    ["C", "What is ALPHA's policy renewal date?"],
  ] as const) {
    const fresh = await chat(memory, id, question);
    if (mode === "explicit") {
      expect(fresh.passive).toMatchObject({ memories: [{ content: RENEWAL }] });
      continue;
    }
    expect(fresh.passive).toBeUndefined();
    if (mode === "disabled") {
      expect(fresh.authoring).toBeUndefined();
      continue;
    }
    expect(fresh.authoring).toContain("k1: candidate");
    expect(fresh.authoring).toContain(RENEWAL);
  }

  if (mode === "automatic") {
    const [pending] = snapshot.learningCandidates!;
    await memory.promoteCandidate!({
      id: pending!.id, revision: pending!.revision, source: "web_ui",
      context: { abortSignal: new AbortController().signal },
    });
    const promoted = await chat(memory, "D", "When does vehicle ALPHA insurance renew?");
    expect(promoted.passive).toMatchObject({ memories: [{ content: RENEWAL }] });
  }
});
