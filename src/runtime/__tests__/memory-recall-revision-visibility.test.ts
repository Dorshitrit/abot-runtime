import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import type { LongTermMemoryRetrieval } from "../long-term-memory/contracts.js";
import type { RecallProjection } from "../long-term-memory/recall-context.js";
import { boundMemoryRecallResult } from "../long-term-memory/recall-result.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import {
  createMemoryRecallHarness, FINAL_RESPONSE, modelMessages, recallCapsules, REQUEST_PROMPT,
  type RecallModelInput, type RecallPolicy,
} from "./support/memory-recall-runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { workerFusedDecision } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const oldValue = "Use the legacy display format.";
const independent = "Keep dates in ISO format.";
const broadQuery = "Formatting and date preferences";
const latestQuery = "Current display format";
const columns = JSON.stringify(Array.from({ length: 210 }, (_, i) => [`f${i}`, `h${i}`]));
const plain = "New display format: " + columns.replaceAll('"', "'");
const template = "Current display format reference: " + "Show dates before titles. ".repeat(77).trimEnd();

// Only the first explicit query matches both records. Passive retrieval is empty
// so any obsolete value at the end must have come from the earlier lookup.
function vector(text: string) {
  if (text === REQUEST_PROMPT) return [-1, 0];
  if (text === independent) return [0, 1];
  if (text === broadQuery) return [1, 1];
  return [1, 0];
}

function recalls(input: RecallModelInput) {
  return recallCapsules(input).flatMap(capsule => capsule.recalls as readonly RecallProjection[]);
}

async function runRevision(policy: RecallPolicy, revision: string, competingRecord = false) {
  const memory = createLongTermMemoryService({
    enabled: true,
    emitClientEvents: false,
    repository: createInMemoryLongTermMemoryRepository(),
    embeddings: {
      async embed({ texts }) {
        return { modelFingerprint: "test", dimensions: 2, vectors: texts.map(vector) };
      },
    },
  });
  try {
    const context = { abortSignal: new AbortController().signal };
    const initial = { context, source: "web_ui" as const, tags: ["format"] };
    const { record } = await memory.create({ ...initial, content: oldValue });
    await memory.create({ ...initial, content: independent });
    const results: LongTermMemoryRetrieval[] = [];
    const decisions: RecallModelInput[] = [];
    const harness = createMemoryRecallHarness({
      policy,
      classifyProcedure: () => ({ requiresProcedure: true }),
      delegate: () => ({ action: "invoke_role", roleId: "worker", objective: "Identify which preferences are needed." }),
      async retrieve(input) {
        const result = await memory.retrieve(input);
        results.push(result);
        return result;
      },
      async decide(input) {
        if (input.modelStep === "worker.decision") return workerFusedDecision(input, { action: "return_result" });
        if (input.modelStep === "worker.result") return "The display and date preferences are relevant.";
        decisions.push(input);
        if (decisions.length === 1) return { action: "recall_memory", query: broadQuery };
        if (decisions.length === 2) {
          await memory.update({
            context, id: record.id, expectedUpdatedAt: record.updatedAt,
            content: revision, tags: ["format"],
          });
          if (competingRecord) await memory.create({ ...initial, content: template });
          return { action: "recall_memory", query: latestQuery };
        }
        return { action: "respond" };
      },
    });
    const request = deriveTestRequestExecutionScope(harness.request, {
      longTermMemory: { ...memory, retrieve: harness.memory.retrieve, scheduleCandidates: harness.memory.scheduleCandidates },
    });
    await expect(runRequestRunner(request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
    expect(harness.memory.retrieve.mock.calls.map(([input]) => input.query))
      .toEqual([REQUEST_PROMPT, broadQuery, latestQuery]);
    expect(results[0]!.records).toEqual([]);
    expect(decisions).toHaveLength(policy === "supervisor-worker-v1" ? 4 : 3);
    expect(recalls(decisions[1]!)[0]!.memories).toContainEqual(record);
    // Prove the newest record survived the service and the individual receipt limit.
    const receipt = boundMemoryRecallResult(results[2]!);
    expect(receipt).toMatchObject({
      outcome: "found", omittedRecordCount: 0,
      records: [...(competingRecord ? [{ content: template }] : []), { id: record.id, content: revision }],
    });
    const responses = harness.gatewayInvoke.mock.calls.map(([input]) => input)
      .filter(input => input.modelStep === "supervisor.response" || input.modelStep === "execution.response");
    expect(responses.length).toBeGreaterThan(0);
    return { decision: decisions.slice(2), response: responses, receiptSize: JSON.stringify(receipt).length };
  } finally {
    await memory.retention?.stop();
  }
}

describe.each<RecallPolicy>(["execution-agent-v1", "supervisor-worker-v1"])("%s memory revisions", policy => {
  test.each(["decision", "response"] as const)("%s sees the new value when it fits", async phase => {
    const inputs = await runRevision(policy, plain);
    for (const input of inputs[phase]) {
      const shown = recalls(input).flatMap(r => r.memories.map(m => m.content));
      expect(shown).toContain(plain);
      expect(shown).toContain(independent);
      expect(JSON.stringify(modelMessages(input))).not.toContain(oldValue);
    }
  });

  describe.each([
    // Same character count as the control. Quotes expand again inside tool messages.
    { pressure: "escaped text", revision: "New display format: " + columns, competing: false },
    { pressure: "two ordinary records", revision: plain, competing: true },
  ])("$pressure", ({ revision, competing }) => {
    test.each(["decision", "response"] as const)("%s never revives an obsolete fact", async phase => {
      const inputs = await runRevision(policy, revision, competing);
      for (const input of inputs[phase]) {
        const entries = recalls(input);
        const shown = entries.flatMap(r => r.memories.map(m => m.content));
        expect(shown).toContain(independent);
        if (competing) expect(shown).toContain(template);
        const newest = entries.find(r => r.recallId === "recall-2");
        const current = newest?.memories.some(m => m.content === revision);
        const omitted = newest?.omittedRecordCount ?? 0;
        expect(current || omitted > 0).toBe(true);
        const detail = `receipt ${inputs.receiptSize} chars, latest visible: ${current}, omitted: ${omitted}`;
        expect(shown.includes(oldValue), detail).toBe(false);
        expect(JSON.stringify(modelMessages(input))).not.toContain(oldValue);
      }
    });
  });
});
