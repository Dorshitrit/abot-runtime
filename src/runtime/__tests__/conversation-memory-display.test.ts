import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { markInvocationContextMessage } from "../../model-gateway/protocol/invocation-context.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { buildConversationMemoryAuthoringContext } from "../long-term-memory/conversation-authoring/context.js";
import { parseConversationMemoryCandidates } from "../long-term-memory/conversation-authoring/contract.js";
import { buildConversationMemoryAuthoringPlainTextMessage } from "../long-term-memory/conversation-authoring/plain-text-context.js";
import { projectInitialMemoryMessage } from "../long-term-memory/initial-context.js";
import { projectLongTermMemoryMessage } from "../long-term-memory/projection.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { MEMORY_RECORD } from "./support/memory-recall-runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { createSupervisorMemoryFusionFixture, MEMORY_KNOWLEDGE, MEMORY_PROPOSAL, memoryFusionCapsules } from "./support/supervisor-memory-fusion-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const stored = { ...MEMORY_KNOWLEDGE.entries[1]!, content: MEMORY_RECORD.content, tags: MEMORY_RECORD.tags };
const passive = projectLongTermMemoryMessage([
  { ...MEMORY_RECORD, id: "other", content: "A different fact." }, MEMORY_RECORD,
])!;
const restored = projectInitialMemoryMessage(JSON.parse(JSON.stringify({ message: passive })))!;

function authoring(message?: ChatMessage) {
  return buildConversationMemoryAuthoringContext(
    { requestId: "r", sessionId: "s", prompt: "My preference has changed." },
    { version: 0, updates: [] },
    { ...MEMORY_KNOWLEDGE, entries: [
      { ...stored, mutable: true },
      { ...MEMORY_KNOWLEDGE.entries[0]!, content: stored.content, tags: stored.tags },
      { ...stored, tags: ["different"] },
      { ...stored, content: stored.content + " Updated." },
    ] }, message,
  );
}

test("only identical stored display fields are shared, retaining the original update binding", () => {
  const snapshot = restored.content;
  const context = authoring(restored);
  const entries = JSON.parse(context.message.content).entries;
  expect(entries[0]).toEqual({ ref: "k1", kind: "memory", mutable: true, certainty: stored.certainty,
    contentAndTagsFrom: "memories[1]" });
  expect(entries[1]).toMatchObject({ ref: "k2", kind: "candidate", content: stored.content, tags: stored.tags });
  expect(entries[2]).toMatchObject({ ref: "k3", content: stored.content, tags: ["different"] });
  expect(entries[3].content).toBe(stored.content + " Updated.");
  const plain = buildConversationMemoryAuthoringPlainTextMessage(context);
  expect(plain.content.split("memories[1]")).toHaveLength(2);
  expect(plain.content.length).toBeLessThan(buildConversationMemoryAuthoringPlainTextMessage(authoring()).content.length);
  expect(context.message.content.length).toBeLessThan(authoring().message.content.length);
  const proposals = ["k1", "k3", "memories[1]"].map(target => ({ ...MEMORY_PROPOSAL, target }));
  const parsed = parseConversationMemoryCandidates(proposals, context);
  expect(parsed).toHaveLength(1);
  expect(parsed[0]!.assessment!.target).toEqual({ ...stored, mutable: true });
  expect(restored.content).toBe(snapshot);
});

test("missing, copied, invalid and unrelated references leave facts self-contained", () => {
  for (const message of [undefined, { ...restored }, markInvocationContextMessage({ role: "system", content: "legacy" }),
    markInvocationContextMessage({ role: "system", content: JSON.stringify({ memories: [MEMORY_RECORD] }) })] as const) {
    expect(authoring(message).displayEntries[0]).toMatchObject({ content: stored.content, tags: stored.tags });
  }
});

test.each(["entry", "after child", "separate"] as const)("SUPER %s uses one stored copy without exposing candidates to RAW", async phase => {
  const fixture = createSupervisorMemoryFusionFixture({ greeting: phase !== "after child" });
  const record = { ...MEMORY_RECORD, content: stored.content, tags: stored.tags };
  const retrieve = vi.fn(async () => ({ available: true as const, records: [record], message: projectLongTermMemoryMessage([record]) }));
  fixture.prepare.mockImplementation(async () => ({ ...MEMORY_KNOWLEDGE, entries: [MEMORY_KNOWLEDGE.entries[0]!, stored] }));
  const { runnerConfig } = fixture.request;
  const request = deriveTestRequestExecutionScope(fixture.request, {
    longTermMemory: { ...fixture.memory, retrieve },
    ...(phase === "separate" ? { runnerConfig: { ...runnerConfig, steps: { ...runnerConfig.steps,
      "supervisor.response": { ...runnerConfig.steps["supervisor.response"], timeoutMs: 30_001 },
    } } } : {}),
  });
  await runRequestRunner(request);
  const calls = fixture.invoke.mock.calls.map(([input]) => input);
  const kind = "conversation_memory_authoring_reference_v1";
  const authoringCalls = calls.filter(input => memoryFusionCapsules(input, kind).length);
  expect(authoringCalls.length).toBeGreaterThan(0);
  expect(authoringCalls.at(-1)!.modelStep).toBe(phase === "separate" ? "supervisor.response" : "supervisor.decision");
  for (const input of authoringCalls) {
    expect(JSON.stringify(input.messages).split(record.content)).toHaveLength(2);
    expect(memoryFusionCapsules(input, kind)[0]).toMatchObject({ entries: [
      { kind: "candidate", ref: "k1" },
      { kind: "memory", ref: "k2", mutable: false, contentAndTagsFrom: "memories[0]" },
    ] });
  }
  expect(memoryFusionCapsules(calls.at(-1)!, kind)).toEqual([]);
  expect(JSON.stringify(calls.at(-1)!.messages).split(record.content)).toHaveLength(2);
  expect(retrieve).toHaveBeenCalledOnce();
});
