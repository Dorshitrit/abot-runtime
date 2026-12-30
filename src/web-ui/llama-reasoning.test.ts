import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { resolveModelInvocation } from "../model-gateway/policy/invocation-policy.js";
import { buildLlamaCppChatPayload } from "../model-gateway/providers/llamacpp/payload.js";
import { bindManagedReasoning, cachedLlamaReasoning } from "../model-gateway/providers/llamacpp/reasoning-cache.js";
import type { ModelGatewayRequest, ModelGenerationConfig } from "../model-gateway/types.js";
import { getConfigDashboardSnapshot } from "./config-dashboard-backend.js";
import type { ConfigModelParameterPresentation, ConfigParameterPresentation } from "./config-dashboard-contracts.js";
import { handleModelParameterPreviewRoute } from "./local-runtime/model-parameter-routes.js";

afterEach(() => vi.unstubAllEnvs());
const apiKeyEnv = "ABOT_TEMPLATE_FIXTURE_KEY";
const model = "shared-alias";
const effort = (scope: ConfigParameterPresentation) => scope.parameters.find(field => field.key === "reasoning_effort");
const generation: ModelGenerationConfig = { parameters: {
  reasoning_effort: { mode: "value", value: "minimal" }, thinking_budget: { mode: "value", value: 1024 },
} };
function invoke(baseUrl: string, overrides: ModelGatewayRequest = {}, config = generation) {
  const requestBody: ModelGatewayRequest = { modelStep: "supervisor.response", text: "hello", modelPolicy: {
    providers: { local: { type: "llamacpp", baseUrl, apiKeyEnv } },
    profiles: { selected: { provider: "local", model, contextWindowTokens: 4096, supportsThinking: true, generation: config } },
    defaults: { profileId: "selected" },
  }, ...overrides };
  const invocation = resolveModelInvocation(requestBody);
  return buildLlamaCppChatPayload({ invocation, requestBody, endpoint: "chat" });
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  onTestFinished(() => new Promise<void>(done => server.close(() => done())));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function fixture() {
  const calls: Array<[string?, string?, string?]> = [];
  const baseUrl = await listen((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model_alias: model, chat_template_caps: { supports_reasoning_effort: false },
      chat_template: "{% if enable_thinking %}think{% endif %}{{ messages }}" }));
  });
  vi.stubEnv(apiKeyEnv, "fixture-secret");
  const rootDir = await mkdtemp(join(tmpdir(), "llama-preview-"));
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
  const configPath = join(rootDir, "runtime.config.json");
  const local = { type: "llamacpp", baseUrl: baseUrl + "/v1", apiKeyEnv };
  const other = { type: "ollama", baseUrl };
  const targets = [
    { id: "selected", provider: "local", model, supportsThinking: true, generation },
    { id: "other", provider: "other", model, supportsThinking: true, generation },
  ];
  const profiles = Object.fromEntries(targets.map(({ id, ...profile }) => [id, { ...profile, contextWindowTokens: 4096 }]));
  await writeFile(configPath, JSON.stringify({ models: { providers: { local, other }, profiles } }));
  const origin = await listen((request, response) => {
    void handleModelParameterPreviewRoute({ method: "POST", route: "runtime/config/model-parameters/preview",
      request, response, rootDir, configPath });
  });
  const candidate = { modelId: "selected", providers: { local: { type: local.type }, other: { type: other.type } }, models: targets };
  async function post(data: unknown) {
    return fetch(origin, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(data) });
  }
  async function preview(data: unknown = candidate): Promise<ConfigModelParameterPresentation> {
    const response = await post(data);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
    expect(JSON.stringify(result)).not.toContain("chat_template");
    return result.presentation;
  }
  return { baseUrl, calls, candidate, post, preview, configPath,
    snapshot: () => getConfigDashboardSnapshot({ rootDir, configPath }) };
}

test("saved binding → same-origin preview → switch → actual invocation policy and wire controls", async () => {
  const f = await fixture();
  const before = await readFile(f.configPath);
  const initial = (await f.snapshot()).modelParameters!;
  expect(effort(initial.selected!.model)).toMatchObject({ reasoningMode: "unknown", values: [] });
  expect(f.calls).toEqual([]);
  const view = await f.preview();
  expect(effort(view.model)).toMatchObject({ reasoningMode: "toggle", values: ["none", "medium"],
    control: { mode: "value", value: "minimal" } });
  expect(invoke(f.baseUrl)).toMatchObject({ chat_template_kwargs: { enable_thinking: true }, reasoning_budget_tokens: 1024 });
  expect(invoke(f.baseUrl)).not.toHaveProperty("reasoning_effort");
  const off = invoke(f.baseUrl, {}, { parameters: { reasoning_effort: { mode: "value", value: "none" } } });
  expect(off).toMatchObject({ chat_template_kwargs: { enable_thinking: false }, reasoning_budget_tokens: 0 });
  expect(off).not.toHaveProperty("reasoning_effort");
  expect(invoke(f.baseUrl, {}, { parameters: { reasoning_effort: { mode: "omit" } } })).not.toHaveProperty("chat_template_kwargs");
  expect(invoke(f.baseUrl, { modelOverride: "other" })).toHaveProperty("reasoning_effort", "minimal");
  expect(effort((await f.snapshot()).modelParameters!.selected!.model)?.reasoningMode).toBe("toggle");
  await f.preview();
  expect((await f.snapshot()).modelParameters!.other).toEqual(initial.other);
  expect(f.calls).toEqual([["GET", "/props", "Bearer fixture-secret"]]);
  expect(await readFile(f.configPath)).toEqual(before);
  vi.stubEnv(apiKeyEnv, "different");
  expect(invoke(f.baseUrl)).toHaveProperty("reasoning_effort", "minimal");
  expect(effort((await f.snapshot()).modelParameters!.selected!.model)?.reasoningMode).toBe("unknown");
});

test("only configured llama.cpp targets can be probed, including a calibration on another provider", async () => {
  const { candidate, calls, preview, post } = await fixture();
  expect((await post({ ...candidate, providers: { local: { type: "llamacpp", baseUrl: "http://example.invalid" } } })).status).toBe(400);
  await preview({ ...candidate, providers: { local: { type: "llamacpp", connectionChanged: true } } });
  await preview({ ...candidate, models: [{ ...candidate.models[0], model: "draft" }] });
  const other = { ...candidate, modelId: "other" };
  const original = await preview(other);
  expect(effort(original.model)?.reasoningMode).toBeUndefined();
  expect(calls).toEqual([]);
  const withCalibration = await preview({ ...other, models: [candidate.models[0],
    { ...candidate.models[1], calibration: { task: { profileId: "selected" } } }] });
  expect(withCalibration.model).toEqual(original.model);
  expect(effort(withCalibration.calibration.task!)?.reasoningMode).toBe("toggle");
  expect(calls).toEqual([["GET", "/props", "Bearer fixture-secret"]]);
  const draft = await preview({ ...candidate, providers: { local: { type: "llamacpp", connectionChanged: true } } });
  expect(effort(draft.model)?.reasoningMode).toBe("unknown");
});

test("verified levels narrow saved controls without changing other bindings or allowing stale cleanup", async () => {
  const { baseUrl, snapshot } = await fixture();
  const binding = { baseUrl, apiKey: "fixture-secret", model };
  const old = bindManagedReasoning(baseUrl, binding.apiKey, new Map([[model, { kind: "toggle", levels: [], canDisableThinking: true }]]));
  const release = bindManagedReasoning(baseUrl, binding.apiKey, new Map([[model,
    { kind: "levels", levels: ["low", "high", "max"], canDisableThinking: false }]]));
  onTestFinished(release);
  old();
  expect(effort((await snapshot()).modelParameters!.selected!.model)).toMatchObject({
    reasoningMode: "levels", values: ["low", "high"], omitted: true,
  });
  expect(invoke(baseUrl)).not.toHaveProperty("reasoning_effort");
  expect(invoke(baseUrl, { reasoningOverride: "high" })).toHaveProperty("reasoning_effort", "high");
  expect(invoke(baseUrl, { reasoningOverride: "none" })).not.toHaveProperty("reasoning_effort");
  expect(cachedLlamaReasoning({ ...binding, model: "unrelated" })).toBeUndefined();
  expect(cachedLlamaReasoning({ ...binding, baseUrl: baseUrl + "/other" })).toBeUndefined();
  release();
  expect(cachedLlamaReasoning(binding)).toBeUndefined();
});

test.each(["levels", "unsupported"] as const)("a rejected positive effort keeps the independent budget for %s templates", async kind => {
  const { baseUrl } = await fixture();
  expect(invoke(baseUrl)).toMatchObject({ reasoning_effort: "minimal", reasoning_budget_tokens: 1024 });
  const release = bindManagedReasoning(baseUrl, "fixture-secret", new Map([[model,
    { kind, levels: kind === "levels" ? ["low", "high"] : [], canDisableThinking: false }]]));
  onTestFinished(release);
  for (const agentMode of ["fast", "reasoning", "deep"]) {
    const payload = invoke(baseUrl, { agentMode });
    expect(payload).not.toHaveProperty("reasoning_effort");
    expect(payload).toMatchObject({ reasoning_budget_tokens: 1024, chat_template_kwargs: { enable_thinking: true } });
  }
  const parameters = { reasoning_effort: { mode: "value", value: "minimal" } } as const;
  expect(invoke(baseUrl, {}, { parameters, reasoningBudget: { mode: "server-default" } }))
    .toHaveProperty("reasoning_budget_tokens", -1);
  expect(invoke(baseUrl, {}, { parameters: { ...parameters, thinking_budget: { mode: "omit" } } }))
    .not.toHaveProperty("reasoning_budget_tokens");
  expect(invoke(baseUrl, { reasoningOverride: "none" })).not.toHaveProperty("reasoning_budget_tokens");
  expect(invoke(baseUrl, {}, { parameters: { ...generation.parameters, reasoning_effort: { mode: "value", value: "none" } } }))
    .not.toHaveProperty("reasoning_budget_tokens");
});

test("a template without an effort control cannot add one to the wire even through a step override", async () => {
  const { baseUrl, snapshot } = await fixture();
  const release = bindManagedReasoning(baseUrl, "fixture-secret", new Map([[model,
    { kind: "unsupported", levels: [], canDisableThinking: false }]]));
  onTestFinished(release);
  expect(effort((await snapshot()).modelParameters!.selected!.model)).toMatchObject({
    reasoningMode: "unsupported", supported: false, values: [],
  });
  const projected = invoke(baseUrl, { reasoningOverride: "high" }, { reasoningEffort: "low" });
  expect(projected).not.toHaveProperty("reasoning_effort");
  expect(projected).not.toHaveProperty("chat_template_kwargs");
});
