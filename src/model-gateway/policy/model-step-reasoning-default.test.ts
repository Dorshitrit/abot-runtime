import { expect, test } from "vitest";
import gptOssProfile from "../model-parameter-profiles/builtin/gpt-oss.json" with { type: "json" };
import type { ModelParameterProfile } from "../../shared/model-parameters.js";
import { MODEL_INVOCATION_STEP_DEFINITIONS } from "../../shared/model-step-registry.js";
import { buildLlamaCppChatPayload } from "../providers/llamacpp/payload.js";
import type { ModelGatewayPolicyConfig, ModelGatewayRequest, ModelGenerationConfig } from "../types.js";
import { resolveModelInvocation } from "./invocation-policy.js";

const COMPACTION = "super.compact.whole_source";
const STAGED_COMPACTION_STEPS = [
  "super.compact.coverage", "super.compact.content", "super.compact.continuation", "super.compact.merge",
];
const REASONING_PAYLOAD_KEYS = ["reasoning_effort", "chat_template_kwargs", "reasoning_budget_tokens"];
/** The shape a user gets after enabling thinking for the whole model. */
const MODEL_WIDE_THINKING: ModelGenerationConfig = { parameters: {
  reasoning_effort: { mode: "value", value: "minimal" }, thinking_budget: { mode: "value", value: 1024 },
} };

type Fixture = Readonly<{
  generation?: ModelGenerationConfig;
  model?: string;
  supportsThinking?: boolean;
  policy?: Partial<ModelGatewayPolicyConfig>;
  request?: Partial<ModelGatewayRequest>;
  slot?: Record<string, unknown>;
  stepTarget?: string;
}>;

function request(modelStep: string, fixture: Fixture = {}): ModelGatewayRequest {
  return { text: "hello", agentMode: "reasoning", modelStep, ...fixture.request, modelPolicy: {
    providers: { local: { type: "llamacpp" } },
    profiles: {
      local: { provider: "local", model: fixture.model ?? "fixture", contextWindowTokens: 32768,
        supportsThinking: fixture.supportsThinking ?? true, generation: fixture.generation ?? MODEL_WIDE_THINKING,
        ...(fixture.slot ? { calibration: { [modelStep]: fixture.slot } } : {}) },
      other: { provider: "local", model: "other", contextWindowTokens: 32768, supportsThinking: true,
        generation: { reasoningEffort: "high" } },
    },
    defaults: { profileId: "local", steps: { [modelStep]: fixture.stepTarget ?? modelStep } },
    ...fixture.policy,
  } };
}

function resolve(modelStep: string, fixture?: Fixture) {
  const input = request(modelStep, fixture);
  const invocation = resolveModelInvocation(input);
  const payload = buildLlamaCppChatPayload({ requestBody: input, invocation, endpoint: "chat" }) as Record<string, unknown>;
  return { invocation, payload };
}

test("only whole-source SUPER compaction registers a reasoning default", () => {
  const declared = MODEL_INVOCATION_STEP_DEFINITIONS.filter((step) => step.defaultReasoningEffort !== undefined);
  expect(declared.map((step) => [step.id, step.defaultReasoningEffort])).toEqual([[COMPACTION, "none"]]);
});

test("whole-source SUPER compaction runs without reasoning when thinking is enabled for the whole model", () => {
  const { invocation, payload } = resolve(COMPACTION);
  expect(invocation.think).toBe("none");
  expect(invocation.reasoningBudget).toBeUndefined();
  expect(payload).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false }, reasoning_budget_tokens: 0 });
});

test.each(["fast", "reasoning", "deep"])("%s agent mode does not select reasoning for whole-source SUPER compaction", (agentMode) => {
  expect(resolve(COMPACTION, { generation: {}, request: { agentMode } }).invocation.think).toBe("none");
});

test.each(["worker.decision", "supervisor.decision", "context.compact", "tool_payload.raw", ...STAGED_COMPACTION_STEPS])("%s keeps the model's reasoning", (modelStep) => {
  const { invocation, payload } = resolve(modelStep);
  expect(invocation.think).toBe("minimal");
  expect(payload).toMatchObject({ reasoning_effort: "minimal", reasoning_budget_tokens: 1024 });
});

test.each<[string, ModelGenerationConfig]>([
  ["effort", { reasoningEffort: "low" }],
  ["effort control", { parameters: { reasoning_effort: { mode: "value", value: "low" } } }],
])("a slot for the exact step replaces the default with its %s", (_name, generation) => {
  expect(resolve(COMPACTION, { slot: { generation } }).invocation.think).toBe("low");
});

test("a slot that sets only a reasoning budget for the step keeps the model's effort with that budget", () => {
  const { invocation } = resolve(COMPACTION, { slot: { generation: { parameters: { thinking_budget: { mode: "value", value: 512 } } } } });
  expect(invocation.think).toBe("minimal");
  expect(invocation.reasoningBudget).toEqual({ mode: "tokens", tokens: 512 });
});

test("a slot that inherits the effort control follows the model like any other step", () => {
  const inherited = resolve(COMPACTION, { slot: { generation: { parameters: { reasoning_effort: { mode: "inherit" } } } } });
  expect(inherited.invocation.think).toBe("minimal");
  expect(inherited.invocation.parameters?.warnings).toEqual(resolve("worker.decision").invocation.parameters?.warnings);
});

test("a slot that leaves reasoning unset keeps the default", () => {
  expect(resolve(COMPACTION, { slot: { timeoutMs: 600_000, format: "json" } }).invocation.think).toBe("none");
});

test("a slot that runs the step on another profile keeps the default unless it sets reasoning", () => {
  expect(resolve(COMPACTION, { slot: { profileId: "other" } }).invocation.think).toBe("none");
  expect(resolve(COMPACTION, { slot: { profileId: "other", generation: { reasoningEffort: "medium" } } }).invocation.think).toBe("medium");
});

test("an invocation profile mapped to the step replaces the default", () => {
  const mapped = { stepTarget: "compact", policy: { invocationProfiles: {
    compact: { profileId: "local", generation: { reasoningEffort: "medium" as const } } } } };
  expect(resolve(COMPACTION, mapped).invocation.think).toBe("medium");
});

test("a general invocation profile is not step-specific and does not replace the default", () => {
  const general: Fixture = { policy: {
    invocationProfiles: { general: { profileId: "local", generation: { reasoningEffort: "medium" } } },
    defaults: { profileId: "general" },
  } };
  expect(resolve(COMPACTION, general).invocation.think).toBe("none");
  expect(resolve("worker.decision", general).invocation.think).toBe("medium");
});

test("an invocation reasoning override replaces the default", () => {
  expect(resolve(COMPACTION, { request: { reasoningOverride: "high" } }).invocation.think).toBe("high");
});

const GPT_OSS_CATALOG = { parameterProfiles: { schemaVersion: 1 as const, revision: "fixture", diagnostics: [],
  profiles: [gptOssProfile as ModelParameterProfile] } };
const LOW_EFFORT: ModelGenerationConfig = { parameters: { reasoning_effort: { mode: "value", value: "low" } } };

test.each<[string, Fixture]>([
  ["configured", { model: "gpt-oss:20b", generation: LOW_EFFORT, policy: GPT_OSS_CATALOG }],
  ["overriding", { generation: LOW_EFFORT, policy: GPT_OSS_CATALOG, request: { modelOverride: "gpt-oss:20b" } }],
])("a %s model that cannot disable thinking keeps its reasoning and reports no dropped control", (_name, cannotDisable) => {
  const compaction = resolve(COMPACTION, cannotDisable);
  const decision = resolve("worker.decision", cannotDisable);
  expect(compaction.invocation.think).toBe("low");
  expect(compaction.invocation.parameters?.warnings).toEqual(decision.invocation.parameters?.warnings);
  expect(REASONING_PAYLOAD_KEYS.map((key) => compaction.payload[key])).toEqual(REASONING_PAYLOAD_KEYS.map((key) => decision.payload[key]));
});

test("an explicitly omitted effort control stays omitted", () => {
  const { payload } = resolve(COMPACTION, { generation: { parameters: { reasoning_effort: { mode: "omit" } } } });
  for (const key of REASONING_PAYLOAD_KEYS) expect(payload).not.toHaveProperty(key);
});

test("a model without declared thinking support receives no reasoning control", () => {
  const { invocation, payload } = resolve(COMPACTION, { supportsThinking: false, generation: {} });
  expect(invocation.think).toBeUndefined();
  for (const key of REASONING_PAYLOAD_KEYS) expect(payload).not.toHaveProperty(key);
});
