import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../../runtime/observability/debug-logger.js";
import { projectModelGatewayEstimateInstructions, resolveModelInvocation } from "../invocation-policy.js";
import * as budget from "../providers/envelope-budget.js";
import { renderLlamaCppTemplate } from "../providers/llamacpp/__tests__/render-template-fixture.js";
import { buildLlamaCppChatPayload } from "../providers/llamacpp/payload.js";
import { buildOllamaPayload, buildOllamaRawPayload } from "../providers/ollama/payload.js";
import { buildOpenAIInputTokenCountPayload, buildOpenAIResponsesPayload } from "../providers/openai/payload.js";
import type { ModelGatewayRequest } from "../types.js";
import { createChatHandler } from "./chat-handler.js";
import type { GatewayResponse } from "./contracts.js";
import { createInputTokenCountHandler } from "./input-token-count-handler.js";
import { createInputTokenMeasurementStore } from "./input-token-measurements.js";

const instruction = "Keep your internal reasoning concise. Focus on uncertainties that could change your next step. Once you have enough evidence and have completed the required checks, proceed. Keep the requested detail and format in your output.";
type Provider = "llamacpp" | "ollama";

beforeEach(() => { vi.stubEnv("OLLAMA_NUM_PREDICT", ""); configureDebugLogger({ enabled: false }); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetDebugLoggerConfig(); });

function request(provider: Provider, modelStep: string): ModelGatewayRequest {
  return { agentMode: "deep", modelStep,
    messages: [{ role: "system", content: "Complete the assigned work." }, { role: "user", content: "Check the result." }],
    modelPolicy: { providers: { backend: { type: provider, baseUrl: "http://local.test" } },
      profiles: { chosen: { provider: "backend", model: "custom-profile-model", supportsThinking: true, contextWindowTokens: 8192 } },
      defaults: { profileId: "chosen" } },
  };
}

function assertInstruction(messages: { role: string; content: string }[]) {
  expect(messages.map(message => message.content).join("\n").split(instruction)).toHaveLength(2);
  expect(messages.find(message => message.content.includes(instruction))?.role).toBe("system");
  expect(messages.at(-1)).toEqual({ role: "user", content: "Check the result." });
}

function response(): GatewayResponse & { body: string } {
  return { body: "", setHeader: vi.fn(), write(chunk) { this.body += chunk; }, end(chunk = "") { this.body += chunk; } };
}

test.each(["worker.decision", "tool_payload.raw"])("llama.cpp counts exactly the instructed %s envelope it sends", async step => {
  const input = request("llamacpp", step);
  const original = structuredClone(input);
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const payload = JSON.parse(String(init!.body));
    if (String(url).endsWith("/apply-template")) return Response.json({ prompt: renderLlamaCppTemplate(payload.messages) });
    if (String(url).endsWith("/input_tokens")) return Response.json({ input_tokens: 140 });
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const options = { modelPolicy: input.modelPolicy, fetchImpl };
  const store = createInputTokenMeasurementStore();
  const counted = response();
  const sent = response();
  await createInputTokenCountHandler(options, store)(input, counted);
  await createChatHandler(options, store)(input, sent);
  expect(JSON.parse(counted.body).inputTokens).toBe(140);
  expect(sent.body).toContain('"type":"done"');
  const inference = fetchImpl.mock.calls.filter(([url]) => !String(url).endsWith("/apply-template"));
  expect(inference.map(([url]) => String(url).split("/").at(-1))).toEqual(["input_tokens", "completions"]);
  const envelopes = inference.map(([, init]) => JSON.parse(String(init!.body)));
  expect(envelopes[1]).toEqual(envelopes[0]);
  assertInstruction(envelopes[1].messages);
  expect(projectModelGatewayEstimateInstructions(input, resolveModelInvocation(input))).toEqual([instruction]);
  expect(input).toEqual(original);
});

test.each(["worker.decision", "tool_payload.raw"])("Ollama's %s output allowance and admission use the instructed provider envelope", async step => {
  const input = request("ollama", step);
  const original = structuredClone(input);
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ message: { role: "assistant", content: "ok" }, done: true }));
  const assess = vi.spyOn(budget, "resolveProviderEnvelopeInputTokens");
  const sent = response();
  await createChatHandler({ modelPolicy: input.modelPolicy, fetchImpl })(input, sent);
  expect(sent.body).toContain('"type":"done"');
  expect(fetchImpl).toHaveBeenCalledOnce();
  const payload = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
  assertInstruction(payload.messages);
  expect(payload.think).toBe("high");
  expect(projectModelGatewayEstimateInstructions(input, resolveModelInvocation(input))).toEqual([instruction]);
  const projected = assess.mock.calls[0]![0];
  expect(projected.payload).toEqual(payload);
  expect(payload.options.num_predict).toBe(8192 - budget.estimateProviderEnvelopeInputTokens(payload, projected.tokenEstimation));
  expect(input).toEqual(original);
});

function chatPayload(input: ModelGatewayRequest) {
  const invocation = resolveModelInvocation(input);
  return invocation.profile.provider === "llamacpp"
    ? buildLlamaCppChatPayload({ requestBody: input, invocation, endpoint: "chat" })
    : buildOllamaPayload(input);
}

test.each(["llamacpp", "ollama"] as const)("%s follows the selected route, step calibration, explicit off and unknown reasoning capability", provider => {
  const input = request(provider, "tool_payload.raw");
  const policy = input.modelPolicy!;
  const profile = policy.profiles!.chosen!;
  profile.calibration = { disabled: { generation: { reasoningEffort: "none" } } };
  policy.defaults!.steps = { "worker.decision": "disabled" };
  const disabled = { ...input, modelStep: "worker.decision" };
  expect(JSON.stringify(chatPayload(disabled))).not.toContain(instruction);
  expect(projectModelGatewayEstimateInstructions(disabled, resolveModelInvocation(disabled))).toEqual([]);
  assertInstruction(chatPayload(input).messages as { role: string; content: string }[]);
  expect(JSON.stringify(chatPayload({ ...input, reasoningOverride: "none" }))).not.toContain(instruction);
  profile.calibration.guided = { instructions: [instruction] };
  policy.defaults!.steps["tool_payload.raw"] = "guided";
  assertInstruction(chatPayload(input).messages as { role: string; content: string }[]);
  expect(projectModelGatewayEstimateInstructions(input, resolveModelInvocation(input))).toEqual([instruction]);
  policy.profiles!.unknown = { provider: "backend", model: "unknown-custom-model", contextWindowTokens: 8192 };
  policy.defaults!.steps["tool_payload.raw"] = "unknown";
  expect(chatPayload(input).model).toBe("unknown-custom-model");
  expect(JSON.stringify(chatPayload(input))).not.toContain(instruction);
  expect(projectModelGatewayEstimateInstructions(input, resolveModelInvocation(input))).toEqual([]);
});

test("llama.cpp's explicit positive and uncapped server-default token budgets both receive the instruction", () => {
  const input = request("llamacpp", "tool_payload.raw");
  for (const reasoningBudget of [{ mode: "tokens", tokens: 512 }, { mode: "server-default" }] as const) {
    input.modelPolicy!.profiles!.chosen!.generation = { reasoningEffort: "high", reasoningBudget };
    const wire = chatPayload(input);
    expect(wire.reasoning_budget_tokens).toBe(reasoningBudget.mode === "tokens" ? 512 : -1);
    assertInstruction(wire.messages as { role: string; content: string }[]);
  }
});

test("llama.cpp's zero budget disables the instruction even with a positive effort", () => {
  const input = request("llamacpp", "worker.decision");
  input.modelPolicy!.profiles!.chosen!.generation = { reasoningEffort: "high", reasoningBudget: { mode: "tokens", tokens: 0 } };
  const payload = chatPayload(input);
  expect(payload.reasoning_budget_tokens).toBe(0);
  expect(payload.messages).toEqual(input.messages);
  expect(projectModelGatewayEstimateInstructions(input, resolveModelInvocation(input))).toEqual([]);
});

test("provider-native raw defaults and structured repair can disable an otherwise thinking Ollama profile", () => {
  const input = request("ollama", "worker.decision");
  const repaired = buildOllamaPayload({ ...input, structuredOutputRepair: "json_schema_violation",
    format: { type: "json_schema", name: "answer", schema: { type: "object" } } });
  const raw = buildOllamaRawPayload({ ...input, prompt: "Check the result." });
  for (const payload of [raw, repaired]) {
    expect(payload.think).toBe(false);
    expect(JSON.stringify(payload.messages)).not.toContain(instruction);
  }
});

test("an actively reasoning cloud profile keeps its count and response envelopes free of the local instruction", () => {
  const input = request("llamacpp", "worker.decision");
  input.modelPolicy!.providers!.backend = { type: "openai" };
  input.modelPolicy!.profiles!.chosen!.generation = { reasoningEffort: "high" };
  expect(resolveModelInvocation(input).think).toBe("high");
  expect(projectModelGatewayEstimateInstructions(input, resolveModelInvocation(input))).toEqual([]);
  for (const build of [buildOpenAIInputTokenCountPayload, buildOpenAIResponsesPayload]) {
    expect(JSON.stringify(build(input))).not.toContain(instruction);
  }
});

test("Ollama preserves viable thinking when adding guidance alone would break its output allowance constraint", () => {
  const input = request("ollama", "worker.decision");
  const baseline = buildOllamaPayload({ ...input, reasoningOverride: "none" });
  const originalAllowance = (baseline.options as { num_predict: number }).num_predict;
  input.modelPolicy!.profiles!.chosen!.generation = { parameters: { reasoning_effort: { mode: "value", value: "high" } } };
  input.modelPolicy!.parameterProfiles = { schemaVersion: 1, revision: "fixture", diagnostics: [], profiles: [
    { schemaVersion: 1, id: "fixture", match: [{ kind: "exact", pattern: "custom-profile-model" }],
      reasoning: { efforts: ["high"], canDisableThinking: false },
      constraints: { reasoning_effort: { requires: { key: "max_output_tokens", values: [originalAllowance], allowMissing: true } } } },
  ] };
  const payload = buildOllamaPayload(input);
  expect(payload.think).toBe("high");
  expect(payload.messages).toEqual(input.messages);
  expect(payload).toHaveProperty("options.num_predict", originalAllowance);
  expect(projectModelGatewayEstimateInstructions(input, resolveModelInvocation(input))).toEqual([]);
});
