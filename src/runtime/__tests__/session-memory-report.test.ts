import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expect, onTestFinished, test, vi } from "vitest";
import { sendSessionMemories } from "../../web-ui/local-runtime/session-memories.js";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import { LocalMemoryDispatcher } from "../local-host/app-memory-dispatch.js";
import { createLocalMemoryClient } from "../local-host/client-memory.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { buildConversationMemoryAuthoringContext } from "../long-term-memory/conversation-authoring/context.js";
import { parseConversationMemoryCandidates } from "../long-term-memory/conversation-authoring/contract.js";
import { scheduleFinalResponseMemory } from "../long-term-memory/finalization.js";
import type { MemoryCandidate } from "../long-term-memory/contracts.js";
import type { SessionSnapshot } from "../../sessions/types.js";

const sessionId = "chat-one";
const requestId = "reply";
const now = () => new Date("2026-12-20T12:00:00.000Z");
function explicit(content: string): MemoryCandidate {
  return { content, tags: [], assessment: {
    explicitlyRequested: true, score: 95, reason: "Direct request", reinforced: true,
    evidence: { sourceSessionId: sessionId, sourceRequestId: requestId,
      observedAt: now().toISOString(), evidenceDigest: "a".repeat(64) },
  } };
}

function withRejectedSource(...valid: string[]) {
  const prompt = "Remember that my desk is oak and my chair is blue.";
  const context = buildConversationMemoryAuthoringContext({ requestId, sessionId, prompt },
    { version: 0, updates: [] }, { entries: [], omitted: 0, referenceTime: now().toISOString() });
  const base = { score: 95, tags: [], reason: "Direct request", reinforced: true, target: null, explicitlyRequested: true };
  return parseConversationMemoryCandidates([
    ...valid.map(content => ({ ...base, content, sourceRef: context.sources[0]!.ref })),
    { ...base, content: "The user's chair is blue.", sourceRef: "not-offered" },
  ], context);
}

function fixture() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const memory = createLongTermMemoryService({
    enabled: true, emitClientEvents: false, repository: createInMemoryLongTermMemoryRepository(),
    now, createId: () => "memory-id",
    embeddings: { async embed({ texts }) {
      await gate;
      return { modelFingerprint: "test", dimensions: 1, vectors: texts.map(() => [1]) };
    } },
  });
  onTestFinished(() => { release(); return memory.retention!.stop(); });
  const owner = new LocalMemoryDispatcher(memory);
  const { service } = createLocalMemoryClient((method, args) =>
    owner.call(method, structuredClone(args), { id: "browser", onClose: () => () => {}, callClient: async () => undefined }), true);
  const snapshot: SessionSnapshot = {
    sessionId, title: "Test", messages: [], requests: [], nextCursor: null,
    messageIndex: [{ id: 1, role: "assistant", requestId, createdAt: now().getTime() }],
  };
  const getSessionSnapshot = vi.fn<() => Promise<SessionSnapshot | null>>().mockResolvedValue(snapshot);
  const read = async (id = sessionId) => {
    const response = new ServerResponse(new IncomingMessage(new Socket()));
    const end = vi.spyOn(response, "end");
    await sendSessionMemories(response, { sessions: { getSessionSnapshot }, longTermMemory: service }, id);
    expect(response.getHeader("cache-control")).toBe("private, no-store");
    return { status: response.statusCode, data: JSON.parse(String(end.mock.calls[0]?.[0])) };
  };
  return { release, memory, service, read, snapshot, getSessionSnapshot };
}

test("a rejected explicit source reaches the owner without a write, a queued event or rejected text", async () => {
  const { read, service, memory } = fixture();
  const onEvent = vi.fn();
  const candidates = withRejectedSource();
  scheduleFinalResponseMemory({ service, sessionId, requestId, candidates, onEvent });
  expect((await read()).data).toEqual({ ok: true, pending: false, items: [], failedRequestIds: [requestId] });
  expect((await memory.list()).total).toBe(0);
  expect((await read("other")).data.failedRequestIds).toEqual([]);
  expect(onEvent).not.toHaveBeenCalled();
});

test.each([false, true])("a source rejection and a valid save publish a single partial notice after completion (another failure=%s)", async (anotherFailure) => {
  const { read, service, release } = fixture();
  const text = "The user's desk is oak.";
  const candidates = withRejectedSource(text, ...(anotherFailure ? [" "] : []));
  scheduleFinalResponseMemory({ service, sessionId, requestId, candidates });
  expect((await read()).data).toEqual({ ok: true, pending: true, items: [], failedRequestIds: [] });
  release();
  await vi.waitFor(async () => expect((await read()).data).toEqual({
    ok: true, pending: false, failedRequestIds: [requestId],
    items: [{ id: "memory-id", position: 0, requestId, action: "created", text }],
  }));
});

test("a detached partial write surfaces only the committed fact through the owner with events off", async () => {
  const { memory, read, release, snapshot, getSessionSnapshot } = fixture();
  const onEvent = vi.fn();
  const text = "The insurance renews on July 9.";
  scheduleFinalResponseMemory({ service: memory, sessionId, requestId, onEvent,
    candidates: [explicit("  "), explicit(text)] });
  expect((await read()).data).toEqual({ ok: true, pending: true, items: [], failedRequestIds: [] });
  expect((await read("other")).data).toEqual({ ok: true, pending: false, items: [], failedRequestIds: [] });
  release();
  await vi.waitFor(async () => expect((await read()).data).toEqual({
    ok: true, pending: false, failedRequestIds: [requestId],
    items: [{ id: "memory-id", position: 0, requestId, action: "created", text }],
  }));
  expect(onEvent).not.toHaveBeenCalled();
  expect(getSessionSnapshot).toHaveBeenCalledWith(sessionId, { identitiesOnly: true, includeRequests: false });
  snapshot.messageIndex = [{ id: 2, role: "user", requestId, createdAt: 1 }];
  expect((await read()).data).toEqual({ ok: true, pending: false, items: [], failedRequestIds: [] });
  snapshot.messageIndex = [];
  expect((await read()).data.items).toEqual([]);
  getSessionSnapshot.mockResolvedValue(null);
  expect(await read()).toEqual({ status: 404, data: { ok: false, error: "session_not_found" } });
});

test("a failed explicit save surfaces no candidate text, including on a projection error", async () => {
  const { memory, read, getSessionSnapshot } = fixture();
  scheduleFinalResponseMemory({ service: memory, sessionId, requestId, candidates: [explicit("")] });
  await vi.waitFor(async () => expect((await read()).data).toEqual({
    ok: true, pending: false, failedRequestIds: [requestId], items: [],
  }));
  getSessionSnapshot.mockRejectedValue(new Error("sensitive error"));
  expect(await read()).toEqual({ status: 503, data: { ok: false, error: "session_memories_unavailable" } });
});

test.each(["first", "second", "automatic"] as const)(
  "a stalled %s write only reports outstanding explicit work once at the queue deadline",
  async stalled => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const embed = vi.fn(async ({ texts }: { texts: readonly string[] }) => {
      if (texts.includes(stalled)) await gate;
      return { modelFingerprint: "test", dimensions: 1, vectors: texts.map(() => [1]) };
    });
    const memory = createLongTermMemoryService({
      enabled: true, emitClientEvents: false, repository: createInMemoryLongTermMemoryRepository(),
      now, backgroundSaveTimeoutMs: 100, embeddings: { embed },
    });
    onTestFinished(async () => {
      release();
      vi.useRealTimers();
      await memory.retention!.stop();
    });
    const candidates = [explicit("first")];
    if (stalled === "second") candidates.push(explicit("second"));
    if (stalled === "automatic") candidates.push({ content: "automatic", tags: [] });
    scheduleFinalResponseMemory({ service: memory, sessionId, requestId, candidates });
    await vi.advanceTimersByTimeAsync(99);
    expect(embed.mock.calls.some(([{ texts }]) => texts.includes(stalled))).toBe(true);
    expect((await memory.getSessionMemoryReport!(sessionId)).pendingRequestIds).toEqual([requestId]);
    await vi.advanceTimersByTimeAsync(1);
    const result = await memory.getSessionMemoryReport!(sessionId);
    expect(result.pendingRequestIds).toEqual([]);
    expect(result.items.map(item => item.text)).toEqual(stalled === "first" ? [] : ["first"]);
    expect(result.failedRequestIds).toEqual(stalled === "automatic" ? [] : [requestId]);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(await memory.getSessionMemoryReport!(sessionId)).toEqual(result);
  },
);

test("the browser scopes session memory reads to the selected local environment without HTTP caching", async () => {
  const fetchImpl = vi.fn(async () => Response.json({ items: [], pending: false, failedRequestIds: [] }));
  const client = createRuntimeWebClient({ getConfig: () => ({ backend: "runtime" }),
    getEnvironmentId: () => "dev", fetchImpl, origin: "http://localhost" });
  const signal = new AbortController().signal;
  expect(client.supportsSessionMemories()).toBe(true);
  await client.listSessionMemories({ environmentId: "prod", sessionId: "a b", signal });
  expect(fetchImpl).toHaveBeenCalledWith("/web-api/chat/sessions/a%20b/memories?environment=prod",
    expect.objectContaining({ signal, cache: "no-store" }));
});
