import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";

import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import { LONG_TERM_MEMORY_EVENTS } from "../long-term-memory/events.js";
import { projectLongTermMemoryMessage } from "../long-term-memory/projection.js";
import type { ModelGatewayClient } from "../ports.js";
import { retrieveResponseLongTermMemory } from "../long-term-memory/response-context.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import {
  createMemoryRecallHarness, FINAL_RESPONSE, MEMORY_RECORD, modelMessages, REQUEST_PROMPT, responseDecision,
  type RecallModelInput, type RecallPolicy,
} from "./support/memory-recall-runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

async function storedMemories(contents: string[]) {
  const abortSignal = new AbortController().signal;
  const service = createLongTermMemoryService({
    enabled: true,
    emitClientEvents: true,
    repository: createInMemoryLongTermMemoryRepository(),
    now: () => new Date("2026-08-26T10:00:00.000Z"),
    embeddings: {
      async embed({ texts }) {
        return {
          modelFingerprint: "visibility",
          dimensions: 2,
          vectors: texts.map(text => text === REQUEST_PROMPT || text.includes("priority") ? [1, 0] : [0.8, 0.6]),
        };
      },
    },
  });
  onTestFinished(async () => { await service.retention?.stop(); });
  for (const content of contents) {
    const { record } = await service.create({
      content, tags: [], source: "management_api", context: { abortSignal },
    });
    expect(record.content).toBe(content);
  }
  return service;
}

async function passiveVisibility(contents: string[]) {
  const service = await storedMemories(contents);
  const abortSignal = new AbortController().signal;
  const retrieve = vi.fn(service.retrieve);
  const onEvent = vi.fn();
  const message = await retrieveResponseLongTermMemory({
    requestId: "passive-request", sessionId: "passive-session", prompt: "priority",
    abortSignal, onEvent, longTermMemory: { ...service, retrieve },
  }, { version: 0, updates: [] });

  expect(retrieve).toHaveBeenCalledOnce();
  const call = retrieve.mock.results[0]!;
  if (call.type !== "return") throw new Error("Memory retrieval did not return");
  const result = await call.value;
  expect(result.available).toBe(true);
  const ranked = result.records.map(record => record.content);
  expect(ranked).toHaveLength(contents.length);
  expect(onEvent).toHaveBeenCalledWith(
    LONG_TERM_MEMORY_EVENTS.RETRIEVAL_COMPLETED,
    expect.objectContaining({ retrievedCount: ranked.length }),
  );
  const projected: { content: string }[] = message ? JSON.parse(message.content).memories : [];
  const shown = projected.map(record => record.content);
  expect(shown).toEqual(ranked.filter(content => shown.includes(content)));
  return { ranked, shown, omitted: ranked.length - shown.length };
}

describe("passive memory visibility at request startup", () => {
  test.each([6, 7])("reports all %i short matches and shows the highest-ranked prefix", async count => {
    const records = Array.from({ length: count - 1 }, (_, i) => `note ${i}`);
    const { shown, ranked, omitted } = await passiveVisibility([...records, "priority"]);
    expect(ranked[0]).toBe("priority");
    expect(shown).toEqual(ranked.slice(0, shown.length));
    expect(omitted).toBeLessThanOrEqual(count - 6);
  });

  test("a long lower-ranked match does not hide smaller facts that still fit", async () => {
    const first = "priority".padEnd(3_200, "a");
    const second = "second".padEnd(3_200, "b");
    const { ranked, shown, omitted } = await passiveVisibility([first, second, "tail"]);
    expect(ranked).toEqual([first, second, "tail"]);
    expect(shown).toContain(first);
    expect(shown).toContain("tail");
    expect(omitted).toBeLessThanOrEqual(1);
  });

  // The original envelope for one unescaped 4,000-character record is 4,285
  // characters. Every backslash adds one more during JSON serialization.
  test.each([
    { escapes: 0, others: ["secondary"] },
    { escapes: 1_715, others: [] },
    { escapes: 1_716, others: [] },
    { escapes: 1_716, others: ["secondary"] },
  ])("keeps the top match with $escapes escapes and other matches $others", async ({ escapes, others }) => {
    const first = ("priority " + "a\\".repeat(escapes)).padEnd(4_000, "x");
    const { ranked, shown, omitted } = await passiveVisibility([...others, first]);
    expect(ranked[0]).toBe(first);
    const counts = `retrieved ${ranked.length}, shown ${shown.length}, omitted ${omitted}`;
    expect(shown[0] === first, counts).toBe(true);
  });
});

test.each([
  ["execution-agent-v1", "execution.decision"],
  ["execution-agent-v1", "execution.response"],
  ["supervisor-worker-v1", "supervisor_fused_routing"],
  ["supervisor-worker-v1", "supervisor_memory_candidates"],
  ["supervisor-worker-v1", "supervisor.response"],
] as const)("an escaped top fact cannot block %s at %s", async (policy, phase) => {
  const records = [{ ...MEMORY_RECORD, content: "escaped-top " + "a\\".repeat(1_950) }];
  const message = projectLongTermMemoryMessage(records)!;
  expect(message.content.length).toBeGreaterThan(6_000);
  const harness = createMemoryRecallHarness({
    policy, retrieve: async () => ({ available: true, records, message }),
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate: () => responseDecision(policy),
    decide: () => responseDecision(policy),
  });
  const atPhase = (input: RecallModelInput) => phase === input.modelStep ||
    (typeof input.format === "object" && input.format?.name === phase);
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => {
    const { profile, model } = resolveModelInvocation(input);
    const pressured = atPhase(input) && modelMessages(input).some(m => m.content === message.content);
    return { inputTokens: pressured ? 31_000 : 1_000, profileId: profile.id, provider: profile.provider,
      model, contextWindowTokens: profile.contextWindowTokens, source: "provider_input_token_count" };
  });
  const request = deriveTestRequestExecutionScope(harness.request, {
    modelGatewayClient: { ...harness.request.modelGatewayClient, countInputTokens },
  });
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(harness.memory.retrieve).toHaveBeenCalledOnce();
  const inputs = harness.gatewayInvoke.mock.calls.map(([input]) => input);
  const attempted = inputs.filter(atPhase);
  expect(attempted.length).toBeGreaterThan(0);
  expect(attempted.every(input => modelMessages(input).some(m => m.content === REQUEST_PROMPT))).toBe(true);
  expect(attempted.some(input => modelMessages(input).some(m => m.content === message.content))).toBe(false);
  expect(inputs.some(i => !atPhase(i) && modelMessages(i).some(m => m.content === message.content))).toBe(true);
});

// A fact can also be included solely to identify a target for a memory update.
// That separate reference is explicitly scoped to memoryCandidates.
function visibility(input: RecallModelInput, markers: string[]) {
  const messages = modelMessages(input);
  const visible = (authoring: boolean) => markers.filter(marker => messages.some(message =>
    message.content.includes("conversation_memory_authoring_reference_v1") === authoring &&
    message.content.includes(marker),
  ));
  return { passive: visible(false), authoring: visible(true) };
}

describe.each<RecallPolicy>(["execution-agent-v1", "supervisor-worker-v1"])("%s passive inputs", policy => {
  test.each([
    { name: "seven short facts", extra: 6, escapes: 0 },
    { name: "top fact over the serialized limit", extra: 1, escapes: 1_716 },
  ])("retains the top match in decision and answer for $name", async ({ extra, escapes }) => {
    const markers = ["priority-field", ...Array.from({ length: extra }, (_, i) => `stored-note-${i}`)];
    const first = escapes ? ("priority-field " + "a\\".repeat(escapes)).padEnd(4_000, "x") : markers[0]!;
    const memory = await storedMemories([first, ...markers.slice(1)]);
    const harness = createMemoryRecallHarness({
      policy,
      decide: () => policy === "execution-agent-v1"
        ? responseDecision(policy)
        : { ...responseDecision(policy), memoryCandidates: [] },
    });
    const request = deriveTestRequestExecutionScope(harness.request, {
      longTermMemory: { ...memory, scheduleCandidates: harness.memory.scheduleCandidates },
    });
    await expect(runRequestRunner(request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
    const calls = harness.gatewayInvoke.mock.calls.map(([input]) => input);
    const response = calls.find(input => input.modelStep === "execution.response" ||
      (input.modelStep === "supervisor.response" && !input.format));
    expect(response).toBeDefined();
    const entry = visibility(calls[0]!, markers);
    const answer = visibility(response!, markers);
    const detail = JSON.stringify({ entry, answer });
    if (!escapes) {
      expect(entry.passive.length).toBeGreaterThanOrEqual(6);
      expect(answer.passive).toEqual(entry.passive);
    }
    expect([entry, answer].map(step => step.passive.includes(markers[0]!)), detail).toEqual([true, true]);
  });
});
