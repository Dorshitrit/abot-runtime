import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createInMemorySessionStore } from "../adapters/in-memory-session-store.js";
import { estimateMessagesTokens } from "../context/token-estimator.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  createRootCompactionFixture,
  type RootCompactionPolicy,
} from "./support/root-compaction-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const sessionId = "history-pressure";
const prompt = "Which batch and bin were recorded?";
const first = "batch-SD41";
const latest = "bin-JP89";

// Keep the same amount of text. One large settled turn would free enough
// room, regardless of whether it falls just inside the protected suffix.
async function history(turns: number, largeAt: number) {
  const store = createInMemorySessionStore();
  const total = 62_000;
  const user = "Record this entry.";
  const large = 30_000;
  let remaining = total - turns * user.length - large;
  let smallTurns = turns - 1;
  for (let i = 0; i < turns; i++) {
    const size = i === largeAt ? large : Math.floor(remaining / smallTurns);
    const fact = i === 0 ? first : i === turns - 1 ? latest : "";
    const options = { requestId: `prior-${i}` };
    await store.appendMessage(sessionId, "user", user, options);
    await store.appendMessage(sessionId, "assistant", fact.padStart(size, "detail "), options);
    if (i !== largeAt) {
      remaining -= size;
      smallTurns--;
    }
  }
  expect(remaining).toBe(0);
  return store;
}

async function response(policy: RootCompactionPolicy, turns: number, contextWindowTokens: number, largeAt = 0) {
  const sessionStore = await history(turns, largeAt);
  const f = await createRootCompactionFixture(policy, {
    sessionId, sessionStore, response: true, noActiveEvidence: true, prompt, contextWindowTokens,
    sessionMemoryScope: policy === "execution-agent-v1" ? "execution_agent" : undefined,
  });
  // Measure every candidate from its actual messages, including after a
  // checkpoint. Never make it fit merely because a checkpoint is present.
  const count = vi.mocked(f.request.modelGatewayClient.countInputTokens!);
  count.mockImplementation(async input => ({
    profileId: "compaction-test",
    provider: "openai",
    model: "compaction-test-model",
    contextWindowTokens,
    source: "provider_input_token_count",
    inputTokens: estimateMessagesTokens(input.messages as readonly ChatMessage[]),
  }));

  const invoke = f.invoke.getMockImplementation()!;
  const calls: string[] = [];
  f.invoke.mockImplementation(async input => {
    const step = input.modelStep!;
    calls.push(step);
    const messages = input.messages as readonly ChatMessage[];
    const visible = messages.map(m => m.content).join("\n");
    const facts = visible.match(/(?:batch|bin)-[A-Z]{2}\d{2}/gu) ?? [];
    const summary = facts.join(" ") || "No identifiers.";
    if (step === f.rootStep) return { text: summary, meta: {} };
    if (step === "context.compact") return { text: JSON.stringify({ summary }), meta: {} };
    if (step === "super.compact.whole_source")
      return { text: JSON.stringify({ digest: summary, continuation: summary }), meta: {} };
    if (step === "super.compact.content") return { text: summary, meta: {} };
    return invoke(input);
  });

  const result = await f.run();
  const completed = f.events.filter(e => e.name === "context.compaction.completed").length;
  const saved = (await sessionStore.getSessionById(sessionId))!;
  const checkpoint = policy === "execution-agent-v1"
    ? saved.executionSessionMemoryCheckpoint : saved.sessionMemoryCheckpoint;
  return { result, completed, calls, covered: checkpoint?.coveredMessages.length ?? 0 };
}

describe.each(["supervisor-worker-v1", "execution-agent-v1"] as const)("%s settled history", policy => {
  it.each([9, 10, 11])("preserves both identifiers without compaction when %i turns fit", async turns => {
    const r = await response(policy, turns, 64_000);
    expect(r).toMatchObject({ result: `${first} ${latest}`, completed: 0, covered: 0 });
    expect(r.calls).toHaveLength(1);
  });

  it.each([[9, 0], [10, 0], [11, 0], [11, 1]])(
    "makes room across %i settled turns with the large turn at index %i",
    async (turns, largeAt) => {
      const r = await response(policy, turns, 32_000, largeAt);
      expect(r.result).toBe(`${first} ${latest}`);
      expect(r.completed).toBeGreaterThan(0);
      expect(r.covered).toBeGreaterThan(0);
      expect(r.calls.filter(step => step.endsWith(".response"))).toHaveLength(1);
    },
  );
});
