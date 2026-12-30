import { afterEach, beforeEach, expect, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA } from "../orchestration/worker-capabilities/contracts.js";
import type { ModelGatewayClient } from "../ports.js";
import { createRequestExecutionScope } from "../request/execution-scope.js";
import { runRequestRunner } from "../request/runner.js";
import {
  createMemoryRecallHarness, FINAL_RESPONSE, modelMessages, RECALL_QUERY, REQUEST_PROMPT,
} from "./support/memory-recall-runner.js";
import { supervisorFormatName } from "./support/supervisor-model-phases.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const supervisorRouting = {
  toolName: "agent_tables", operationId: "read_tables", groupId: "tables",
  text: "Fixture guidance for looking up saved records.",
} as const;
const hint = { role: "system", content: supervisorRouting.text };

async function routeWithRecall(mode: "active" | "revoked" | "other_operation" | "plugin" | "pressure") {
  let active = true;
  let routes = 0;
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1",
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate: () => ++routes === 1
      ? { action: "recall_memory", query: RECALL_QUERY }
      : { action: "respond", responseRecommendation: "Explain the lookup outcome." },
    async retrieve({ query }) {
      if (query === RECALL_QUERY && mode === "revoked") active = false;
      return { available: true, records: [] };
    },
    decide: () => { throw new Error("Unexpected legacy routing or child"); },
  });
  const entry = {
    toolName: supervisorRouting.toolName,
    operationId: mode === "other_operation" ? "another_operation" : supervisorRouting.operationId,
    ...(mode === "plugin" ? { pluginName: "fixture" } : {}),
    summary: "Read a record.", catalogGroups: ["tables"], effect: "read_only",
  } as const;
  let measuredWithReceipt = false;
  const countInputTokens: NonNullable<ModelGatewayClient["countInputTokens"]> = async input => {
    const { profile, model } = resolveModelInvocation(input);
    const messages = modelMessages(input);
    const over = messages.some(m => m.role === "tool" && m.toolName === "recall_memory") &&
      messages.some(m => m.content === hint.content);
    if (over) measuredWithReceipt = true;
    return { inputTokens: over ? 31_000 : 1_000, profileId: profile.id, provider: profile.provider, model,
      contextWindowTokens: profile.contextWindowTokens, source: "provider_input_token_count" };
  };
  const request = createRequestExecutionScope({
    seed: {
      ...f.request, executionPolicySelection: { ...f.request.executionPolicySelection!, tables: "enabled" },
      ...(mode === "pressure" ? { modelGatewayClient: { ...f.request.modelGatewayClient, countInputTokens } } : {}),
    },
    executionPolicy: f.request.executionPolicy,
    createWorkerCapabilities: () => ({
      getDecisionReference: async () => active ? { supervisorRouting } : undefined,
      getAvailableTools: () => [entry],
      getDescriptors: () => [{
        capabilityId: entry.operationId, summary: entry.summary, catalogGroups: entry.catalogGroups,
        effect: "observation", controls: EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA,
      }],
      getAdapters: f.getAdapters,
    }),
  });
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  if (mode === "pressure") expect(measuredWithReceipt).toBe(true);
  expect(f.memory.retrieve.mock.calls.map(([input]) => input.query)).toEqual([REQUEST_PROMPT, RECALL_QUERY]);
  const calls = f.gatewayInvoke.mock.calls.map(([input]) => input);
  const routing = calls.filter(input => supervisorFormatName(input) === "supervisor_fused_routing");
  expect(routing).toHaveLength(3);
  for (const input of calls.filter(input => !routing.includes(input)))
    expect(JSON.stringify(input.messages)).not.toContain(hint.content);
  return routing.map(modelMessages);
}

test("routing guidance follows the intact memory lookup only while the reference is still available", async () => {
  const [first, ...withReceipt] = await routeWithRecall("active");
  const [beforeRevocation, afterRevocation, recheck] = await routeWithRecall("revoked");
  for (const messages of [first, beforeRevocation]) {
    expect(messages.slice(-2)).toEqual([hint, { role: "user", content: REQUEST_PROMPT }]);
    expect(messages.filter(message => message.content.includes(hint.content))).toEqual([hint]);
  }
  expect(JSON.stringify(afterRevocation)).not.toContain(hint.content);
  expect(JSON.stringify(recheck)).not.toContain(hint.content);
  const pair = afterRevocation.slice(-2);
  expect(recheck.slice(-2)).toEqual(pair);
  expect(pair).toMatchObject([
    { role: "assistant", toolCalls: [{ name: "recall_memory", callId: "recall-1" }] },
    { role: "tool", toolName: "recall_memory", toolCallId: "recall-1" },
  ]);
  expect(JSON.parse(pair[1].content).recalls).toMatchObject([{ query: RECALL_QUERY, outcome: "empty" }]);
  for (const messages of withReceipt) {
    expect(messages.slice(-3)).toEqual([...pair, hint]);
    expect(messages.filter(message => message.content.includes(hint.content))).toEqual([hint]);
  }
});

test("under context pressure the optional hint yields to the exact recall pair", async () => {
  const [, baseline] = await routeWithRecall("revoked");
  const [first, ...withReceipt] = await routeWithRecall("pressure");
  expect(first).toContainEqual(hint);
  for (const messages of withReceipt) {
    expect(JSON.stringify(messages)).not.toContain(hint.content);
    expect(messages.slice(-2)).toEqual(baseline.slice(-2));
  }
});

test.each(["other_operation", "plugin"] as const)("a shared group alone cannot authorize guidance (%s)", async mode => {
  for (const messages of await routeWithRecall(mode)) {
    expect(JSON.stringify(messages)).toContain("tables");
    expect(JSON.stringify(messages)).not.toContain(hint.content);
  }
});
