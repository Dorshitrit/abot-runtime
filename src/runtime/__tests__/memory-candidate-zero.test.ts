import { expect, onTestFinished, test, vi } from "vitest";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import { prepareConversationMemoryAuthoring } from "../long-term-memory/conversation-authoring/context.js";
import { parseConversationMemoryCandidates } from "../long-term-memory/conversation-authoring/contract.js";
import { MAX_LEARNING_RECEIPTS } from "../long-term-memory/maturation/receipt-capacity.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { MEMORY_PROPOSAL } from "./support/supervisor-memory-fusion-fixture.js";

const positive = { ...MEMORY_PROPOSAL, target: null, score: 95, reinforced: false };
const zero = { ...positive, score: 0, tags: ["excluded"], reason: "No supporting evidence." };
const prompt = "I prefer concise answers.";

type Proposal = Omit<typeof positive, "target"> & { target: string | null };

function fixture() {
  const repository = createInMemoryLongTermMemoryRepository();
  const embed = vi.fn(async ({ texts }: { texts: readonly string[] }) => ({
    modelFingerprint: "test", dimensions: 2, vectors: texts.map(() => [1, 0]),
  }));
  const memory = createLongTermMemoryService({ repository, embeddings: { embed }, enabled: true, emitClientEvents: false });
  onTestFinished(() => memory.retention!.stop());
  let sequence = 0;
  async function prepare(proposals: readonly Proposal[], message = prompt) {
    const request = { longTermMemory: memory, requestId: `request-${++sequence}`, sessionId: "session",
      prompt: message, abortSignal: new AbortController().signal };
    const context = await prepareConversationMemoryAuthoring(request, { version: 0, updates: [] });
    expect(context).toBeDefined();
    const candidates = parseConversationMemoryCandidates(proposals.map(proposal => proposal.explicitlyRequested
      ? { ...proposal, sourceRef: context!.sources[0]!.ref } : proposal), context);
    return { candidates, context: request };
  }
  const process = (input: Awaited<ReturnType<typeof prepare>>) => memory.processCandidates(input);
  const save = async (proposals: readonly Proposal[], message = prompt) => process(await prepare(proposals, message));
  return { repository, embed, save, prepare, process };
}

test("a filtered zero leaves only an empty receipt expiring with its original evidence", async () => {
  const { repository, embed, prepare, process } = fixture();
  const input = await prepare([zero]);
  const observed = Date.parse(input.candidates[0]!.assessment!.evidence.observedAt);
  expect(await process(input)).toMatchObject({ available: true, acceptedCount: 0, rejectedCount: 1 });
  expect(embed).not.toHaveBeenCalled();
  const state = await repository.read();
  expect(state).toMatchObject({
    records: [], learningCandidates: [], learningReceipts: [{
      candidateIds: [], recordIds: [], expiresAt: new Date(observed + 86_400_000).toISOString(),
    }],
  });
  for (const text of [zero.content, zero.reason, ...zero.tags]) expect(JSON.stringify(state)).not.toContain(text);
});

test("redelivering the same filtered zero cannot downgrade later evidence", async () => {
  const { repository, prepare, process, save } = fixture();
  const input = await prepare([zero]);
  await process(input);
  await save([positive], "I usually prefer concise answers.");
  const before = await repository.read();
  expect(before.learningCandidates).toMatchObject([{ score: 95, revision: 1 }]);
  expect(await process(input)).toMatchObject({ available: true, acceptedCount: 0 });
  expect(await repository.read()).toEqual(before);
});

test("a filtered zero protects its batch even with an independent explicit save", async () => {
  const { prepare, process, save, repository } = fixture();
  const message = "Please remember I prefer metric units.";
  const input = await prepare([zero, { ...positive, content: "Prefers metric units.", explicitlyRequested: true }], message);
  await process(input);
  expect((await repository.read()).learningReceipts).toMatchObject([{ candidateIds: [], recordIds: [] }]);
  await save([positive]);
  await process(input);
  expect(await repository.read()).toMatchObject({
    records: [{ content: "Prefers metric units.", automaticManagement: "protected" }],
    learningCandidates: [{ score: 95, revision: 1 }],
  });
});

test("invalid evidence on an excluded zero cannot create a receipt", async () => {
  const { repository, prepare, process } = fixture();
  const input = await prepare([zero]);
  const before = await repository.read();
  const context = { ...input.context, requestId: "unrelated" };
  expect(await process({ ...input, context })).toMatchObject({ available: false });
  expect(await repository.read()).toEqual(before);
});

test.each([true, false])("exclude zero before merging duplicate tags (zero first %s)", async first => {
  const { save, repository } = fixture();
  expect(await save(first ? [zero, positive] : [positive, zero])).toMatchObject({
    acceptedCount: 1, rejectedCount: 1, duplicateCount: 0,
  });
  expect(await repository.read()).toMatchObject({
    records: [], learningCandidates: [{ score: 95, tags: positive.tags, reason: positive.reason }],
  });
});

test.each([true, false])("a zero duplicate cannot make an explicit save depend on learning capacity (zero first %s)", async first => {
  const { save, repository } = fixture();
  const message = "Please remember that I prefer concise answers.";
  const explicit = { ...positive, score: 0, explicitlyRequested: true };
  const now = Date.now();
  const receipts = Array.from({ length: MAX_LEARNING_RECEIPTS }, (_, i) => ({
    batchId: `prior-${i}`, recordIds: [], candidateIds: [], removedCandidateCount: 0,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(),
  }));
  await repository.update(current => ({ ...current, learningReceipts: receipts }));
  expect(await save(first ? [zero, explicit] : [explicit, zero], message)).toMatchObject({
    available: true, acceptedCount: 1, rejectedCount: 1,
  });
  expect((await repository.read()).learningReceipts).toHaveLength(MAX_LEARNING_RECEIPTS);
  expect(await repository.read()).toMatchObject({
    records: [{ content: positive.content, tags: positive.tags, automaticManagement: "protected" }],
    learningCandidates: [],
  });
});

test.each([null, "k1"])("zero can still downgrade an existing candidate (target %s)", async target => {
  const { save, repository } = fixture();
  await save([positive]);
  expect(await save([{ ...zero, target }], "I sometimes prefer longer answers.")).toMatchObject({ acceptedCount: 1 });
  expect((await repository.read()).learningCandidates).toMatchObject([{ score: 0, revision: 2 }]);
});

test("independent reinforcement still promotes a legitimate preference", async () => {
  const { save, repository } = fixture();
  await save([positive]);
  await save([{ ...positive, reinforced: true }], "I always prefer a concise answer.");
  expect(await repository.read()).toMatchObject({
    records: [{ content: positive.content, automaticManagement: "allowed" }], learningCandidates: [],
  });
});
