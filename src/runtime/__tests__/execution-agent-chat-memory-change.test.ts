import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import type WebSocket from "ws";
import { createInMemorySessionStore } from "../adapters/in-memory-session-store.js";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import type { LongTermMemoryRecord } from "../long-term-memory/contracts.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { handleRunRequest } from "../request/handler.js";
import { MEMORY_RECORD, type RecallModelInput } from "./support/memory-recall-runner.js";
import { INVALID_OUTPUT_MODEL_POLICY, INVALID_OUTPUT_RUNNER_CONFIG } from "./support/root-invalid-output-fixture.js";
import { createRuntimeConfig, disposeCompositionFixtures } from "./support/runtime-composition-fixture.js";

const saved: LongTermMemoryRecord = {
  ...MEMORY_RECORD, id: "private-desk-memory", content: "The user's desk is oak.", tags: ["desk"],
  provenance: { kind: "manual", source: "management_api" }, automaticManagement: "protected",
  conversationWrite: { sessionId: "original", requestId: "save", action: "created" },
};
const replacement = "The user's desk is walnut.";
const sessionId = "change-chat";
const requestId = "change-request";
const answer = "Check the memory notice for the result.";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  await disposeCompositionFixtures();
  resetDebugLoggerConfig();
});

async function fixture() {
  const repository = createInMemoryLongTermMemoryRepository();
  const binding = { modelFingerprint: "desk-fixture", dimensions: 2 };
  await repository.update(() => ({
    records: [saved, MEMORY_RECORD],
    vectors: [
      { ...binding, memoryId: saved.id, vector: [1, 0] },
      { ...binding, memoryId: MEMORY_RECORD.id, vector: [0.8, 0.6] },
    ],
  }));
  const memory = createLongTermMemoryService({
    repository, enabled: true, emitClientEvents: false,
    embeddings: { embed: async ({ texts }) => ({ ...binding, vectors: texts.map(() => [1, 0]) }) },
  });
  onTestFinished(async () => { await memory.retention?.stop(); });
  const sessions = createInMemorySessionStore();
  const runtimeConfig = {
    ...(await createRuntimeConfig()), plugins: { enabled: false }, models: INVALID_OUTPUT_MODEL_POLICY,
    modelExecutionPolicies: { "invalid-output-test": { policy: "execution-agent-v1" as const } },
  };
  await writeFile(runtimeConfig.requestRunner.configPath!, JSON.stringify({
    schemaVersion: 2, models: { defaults: { profileId: "invalid-output-test", steps: {} } },
    context: INVALID_OUTPUT_RUNNER_CONFIG.context, stepDefaults: { timeoutMs: 20_000 }, steps: {},
  }));

  async function runChat(turn: {
    sessionId: string; requestId: string; input: string; toolPermissionMode: "full_plus" | "full_access";
  }, script: readonly object[]) {
    await sessions.getOrCreateSession(turn.sessionId);
    await sessions.updateSessionTitle(turn.sessionId, "Desk preference");
    const events: Record<string, unknown>[] = [];
    const ws = { send(data: string) { events.push(JSON.parse(data)); } } as unknown as WebSocket;
    const calls: RecallModelInput[] = [];
    const invoke: ModelGatewayClient["invoke"] = async input => {
      const output = script[calls.length];
      calls.push(input);
      if (!output) throw new Error("unexpected_model_call");
      return { text: JSON.stringify(output), meta: {} };
    };
    await handleRunRequest(ws, {
      type: "run_request", ...turn, agentMode: "reasoning",
      modelPreference: { profileId: "invalid-output-test", scope: "all" },
    }, {
      runtimeConfig, sessionStore: sessions, longTermMemory: memory,
      modelGatewayClient: { invoke, invokeRaw: vi.fn() }, toolRegistry: createConfiguredToolRegistry(runtimeConfig, []),
      abortSignal: new AbortController().signal,
    });
    expect(events.filter(event => event.type === "failed")).toEqual([]);
    expect(events.filter(event => event.type === "completed")).toHaveLength(1);
    expect(calls).toHaveLength(script.length);
    for (const [index, call] of calls.entries()) {
      if (typeof call.format !== "object") throw new Error("missing_structured_format");
      expect(validateJsonSchemaValue(call.format, script[index])).toBeUndefined();
    }
    return calls;
  }
  return { memory, repository, sessions, runChat };
}

test.each([
  ["direct", "update"], ["direct", "delete"], ["separate", "update"], ["separate", "delete"],
] as const)("EA Full+ %s answer commits one explicit %s and a new chat recalls the resulting facts", async (path, action) => {
  const { memory, repository, sessions, runChat } = await fixture();
  const input = action === "update" ? "Please correct my saved desk material to walnut."
    : "Please delete my saved desk material.";
  function authoredAnswer(target: string) {
    const fields = {
      memoryCandidates: [],
      memoryChange: { action, target, requestQuote: input, content: action === "update" ? replacement : null },
    };
    if (path === "direct") return { decision: { action: "respond", response: answer, ...fields } };
    return { finalResponse: answer, ...fields };
  }
  const script = path === "direct" ? [authoredAnswer("k1")] : [{ decision: { action: "respond" } }, authoredAnswer("k1")];
  const calls = await runChat({ requestId, sessionId, input, toolPermissionMode: "full_plus" }, script);
  expect(calls.map(call => call.modelStep)).toEqual(path === "direct"
    ? ["execution.decision"] : ["execution.decision", "execution.response"]);
  const authoring = calls.at(-1)!;
  if (typeof authoring.format !== "object") throw new Error("missing_memory_format");
  expect(JSON.stringify(authoring.format)).toContain('"memoryChange"');
  expect(validateJsonSchemaValue(authoring.format, authoredAnswer("k2"))).toBeDefined();
  const messages = JSON.stringify(authoring.messages);
  expect(messages).toContain(input);
  expect(messages).toContain(saved.content);
  expect(messages).toContain("k1");
  expect(messages).not.toContain(saved.id);
  const session = await sessions.getSessionById(sessionId);
  expect(session!.messages.filter(message => message.role === "assistant").map(message => message.content)).toEqual([answer]);

  await vi.waitFor(async () => {
    const report = await memory.getSessionMemoryReport!(sessionId);
    expect(report.pendingRequestIds).toEqual([]);
    expect(report.failedRequestIds).toEqual([]);
    expect(report.deletedRequestIds ?? []).toEqual(action === "delete" ? [requestId] : []);
    expect(report.items).toEqual(action === "update" ? [
      expect.objectContaining({ id: saved.id, action: "updated", requestId, text: replacement }),
    ] : []);
  });
  expect((await memory.getSessionMemoryReport!("original")).items).toEqual([]);
  const snapshot = await repository.read();
  expect(snapshot.learningCandidates ?? []).toEqual([]);
  expect(snapshot.records.filter(record => record.id !== saved.id)).toEqual([MEMORY_RECORD]);
  const target = snapshot.records.filter(record => record.id === saved.id);
  expect(target).toEqual(action === "update" ? [expect.objectContaining({
    content: replacement, automaticManagement: "protected", conversationWrite: { sessionId, requestId, action: "updated" },
  })] : []);

  const [recall] = await runChat({
    sessionId: "fresh-chat", requestId: "fresh-request", toolPermissionMode: "full_access",
    input: "What do you remember about my desk and formatting preferences?",
  }, [{ decision: { action: "respond", response: "Here are your current preferences.", memoryCandidates: [] } }]);
  expect(JSON.stringify(recall!.format)).not.toContain('"memoryChange"');
  const current = JSON.stringify(recall!.messages);
  expect(current).toContain(MEMORY_RECORD.content);
  expect(current).not.toContain(saved.content);
  expect(current.includes(replacement)).toBe(action === "update");
});
