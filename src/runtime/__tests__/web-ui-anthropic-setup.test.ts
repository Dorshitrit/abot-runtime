import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { supportsPromptCacheBoundary } from "../../model-gateway/policy/prompt-cache-policy.js";
import { listModelProviderSetupDescriptors } from "../../model-gateway/providers/setup-descriptors.js";
import { renderConnectionFields, renderProviderChoices } from "../../web-ui/app/components/runtime-setup/connection-form.js";
// @ts-expect-error The browser module ships without type declarations.
import { editSetupContext, suggestSetupContext } from "../../web-ui/app/components/runtime-setup/connection-state.js";
// @ts-expect-error The browser module ships without type declarations.
import { isEmbeddingProviderType } from "../../web-ui/app/components/runtime-setup/embedding-provider-options.js";
import { isNewModelProviderChoice } from "../../web-ui/app/components/model-setup/provider-choices.js";
// @ts-expect-error The browser module ships without type declarations.
import { providerEditFields } from "../../web-ui/app/components/config-workspace/provider-connections.js";
// @ts-expect-error The browser module ships without type declarations.
import { cleanupModelPromptCache, renderModelPromptCache } from "../../web-ui/app/components/config-workspace/prompt-cache.js";
import {
  discoversProviderModels, modelProviderTraits, modelProviderTypes, supportsProviderPromptCache,
} from "../../web-ui/app/lib/model-provider-traits.js";
import { modelSelectorOptions } from "../../web-ui/app/lib/model-selector-options.js";
import { RuntimeSetupService } from "../../web-ui/local-runtime/runtime-setup-service.js";
import { loadRuntimeConfig } from "../config.js";
import { createModelSetupFixture, type ModelSetupFixture } from "./support/model-setup-fixture.js";

const artifactRoot = resolve(".codex/artifacts/anthropic-web-setup");
const KEY = "fixture-anthropic-not-a-real-secret";

describe("browser provider traits", () => {
  test("mirror the server's setup descriptors, which remain the authority", () => {
    const descriptors = listModelProviderSetupDescriptors();
    expect(modelProviderTypes().sort()).toEqual(descriptors.map(({ type }) => type).sort());
    for (const descriptor of descriptors) {
      const traits = modelProviderTraits(descriptor.type);
      expect({
        label: traits.label, credentialEnvironment: traits.credentialEnvironment, defaultAddress: traits.defaultAddress,
        contextWindowTokens: traits.contextWindowTokens, contextWindowLimits: traits.contextWindowLimits, supportedModels: traits.supportedModels,
        promptCache: supportsProviderPromptCache(descriptor.type),
      }).toEqual({
        label: descriptor.label, credentialEnvironment: descriptor.credentialEnvironment, defaultAddress: descriptor.defaultAddress,
        contextWindowTokens: descriptor.profileDefaults.contextWindowTokens, contextWindowLimits: descriptor.contextWindowLimits,
        supportedModels: descriptor.supportedModels ? [...descriptor.supportedModels] : undefined,
        promptCache: supportsPromptCacheBoundary(descriptor.type),
      });
      if (descriptor.listsModelsWithCredential) expect(discoversProviderModels(descriptor.type)).toBe(true);
    }
  });
});

describe("Anthropic onboarding", () => {
  let rootDir = "";
  let configPath: string | undefined;
  let service: RuntimeSetupService;

  beforeEach(async () => {
    await mkdir(artifactRoot, { recursive: true });
    rootDir = await mkdtemp(join(artifactRoot, "onboarding-"));
    configPath = undefined;
    for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "LLM_RUNTIME_CONFIG_FILE"]) vi.stubEnv(name, "");
    service = new RuntimeSetupService({
      rootDir, getConfigPath: () => configPath,
      activate: async (path: string) => { configPath = path; return { status: "ready" as const }; },
    });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(rootDir, { recursive: true, force: true });
  });

  test("offers Anthropic as a provider that needs an API key", async () => {
    const status = await service.status();
    expect(status.providers.find((provider) => provider.id === "anthropic"))
      .toEqual({ id: "anthropic", label: "Anthropic", requiresApiKey: true, credentialConfigured: false });
    expect(status.providers.find((provider) => provider.id === "openai"))
      .toEqual({ id: "openai", label: "OpenAI", requiresApiKey: true, credentialConfigured: false });
  });

  test("saves the key under the Anthropic environment name and writes a usable profile", async () => {
    const result = await service.save({ provider: "anthropic", model: "claude-haiku-5-5", apiKey: KEY, promptCache: true });
    expect(result).toMatchObject({ setup: { status: "ready" }, activation: { status: "ready" } });
    expect(JSON.stringify(result)).not.toContain(KEY);
    const env = await readFile(join(rootDir, ".env"), "utf8");
    expect(env).toContain(`ANTHROPIC_API_KEY="${KEY}"`);
    expect(env).not.toContain("OPENAI_API_KEY=");
    expect((await stat(join(rootDir, ".env"))).mode & 0o777).toBe(0o600);
    const config = loadRuntimeConfig({ rootDir, configPath });
    expect(config.models?.providers?.anthropic).toEqual({ type: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" });
    expect(config.models?.profiles?.default).toMatchObject({
      provider: "anthropic", model: "claude-haiku-5-5", contextWindowTokens: 200_000, supportsThinking: true,
      options: { prompt_cache_options: { mode: "implicit" } },
    });
    const status = await service.status();
    expect(status.providers.find((provider) => provider.id === "anthropic")).toMatchObject({ credentialConfigured: true });
  });

  test.each([
    ["a missing key", { provider: "anthropic", model: "claude-haiku-5-5" }, "setup_credential_required"],
    ["an unsupported model", { provider: "anthropic", model: "claude-sonnet-5", apiKey: KEY }, "invalid_setup_model"],
    ["a custom address", { provider: "anthropic", model: "claude-haiku-5-5", apiKey: KEY, baseUrl: "http://127.0.0.1:9" }, "unexpected_setup_base_url"],
  ])("rejects %s without writing a credential", async (_case, input, code) => {
    await expect(service.save(input)).rejects.toMatchObject({ code });
    await expect(readFile(join(rootDir, ".env"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("Anthropic in ongoing model setup", () => {
  let fixture: ModelSetupFixture;
  beforeEach(async () => {
    fixture = await createModelSetupFixture(".codex/artifacts/anthropic-web-setup/model-add");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.cleanup();
  });

  test("adds a connection with its own isolated key and the hosted profile defaults", async () => {
    const result = await fixture.service.add({
      profileId: "claude", model: "claude-opus-5-5", newProvider: { id: "work-claude", type: "anthropic" }, apiKey: KEY,
    });
    expect(JSON.stringify(result)).not.toContain(KEY);
    const config = await fixture.readConfig();
    const provider = config.models.providers["work-claude"];
    expect(provider.type).toBe("anthropic");
    expect(provider.apiKeyEnv).toMatch(/^ABOT_MODEL_PROVIDER_[A-F0-9]+_API_KEY$/u);
    expect(process.env[provider.apiKeyEnv]).toBe(KEY);
    expect(await fixture.readModelProfile("claude")).toMatchObject({
      provider: "work-claude", model: "claude-opus-5-5", supportsThinking: true,
      execution: { policy: "execution-agent-v1" },
      capabilities: { inputModalities: ["text", "image"] },
    });
    const catalog = await fixture.service.catalog();
    expect(catalog.providers.find((entry) => entry.id === "work-claude"))
      .toMatchObject({ type: "anthropic", requiresApiKey: true, credentialConfigured: true });
  });

  test("requires a key for a new connection and rejects an unsupported model", async () => {
    await expect(fixture.service.add({ profileId: "claude", model: "claude-opus-5-5", newProvider: { id: "work-claude", type: "anthropic" } }))
      .rejects.toMatchObject({ code: "model_credential_required" });
    await expect(fixture.service.add({ profileId: "claude", model: "claude-3-opus", newProvider: { id: "work-claude", type: "anthropic" }, apiKey: KEY }))
      .rejects.toMatchObject({ code: "invalid_model_id" });
    expect((await fixture.readConfig()).models.providers["work-claude"]).toBeUndefined();
  });

  test("lists the provider's supported models with the typed key, without saving it", async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: [{ id: "claude-haiku-5-5" }, { id: "claude-3-haiku" }, { id: "claude-opus-5-5" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const setup = new RuntimeSetupService({ rootDir: fixture.rootDir, getConfigPath: () => undefined, activate: async () => ({ status: "ready" as const }) });
    const inspected = await setup.inspectConnection({ provider: "anthropic", apiKey: KEY }, new AbortController().signal);
    expect(inspected).toEqual({ models: ["claude-opus-5-5", "claude-haiku-5-5"] });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(init.headers).toMatchObject({ "x-api-key": KEY, "anthropic-version": "2026-10-21" });
    expect(await fixture.readEnv()).not.toContain(KEY);
  });

  test("explains a missing key and a rejected key instead of guessing models", async () => {
    const setup = new RuntimeSetupService({ rootDir: fixture.rootDir, getConfigPath: () => undefined, activate: async () => ({ status: "ready" as const }) });
    const signal = new AbortController().signal;
    await expect(setup.inspectConnection({ provider: "anthropic" }, signal)).rejects.toMatchObject({ code: "connection_credential_required" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    await expect(setup.inspectConnection({ provider: "anthropic", apiKey: KEY }, signal)).rejects.toMatchObject({ code: "model_connection_unavailable" });
  });
});

describe("Anthropic in the browser forms", () => {
  const formState = (overrides: Record<string, unknown> = {}) => ({
    providers: [{ id: "anthropic", label: "Anthropic", requiresApiKey: true, credentialConfigured: false }],
    provider: "anthropic", modelId: "", contextWindowTokens: "200000", baseUrl: "", ...overrides,
  });

  test("asks for the provider's own key, offers model discovery and the cache option", () => {
    const html = renderConnectionFields(formState());
    expect(html).toContain('placeholder="Enter your Anthropic API key"');
    expect(html).toContain('data-runtime-setup-action="inspect-model-connection"');
    expect(html).toContain(">Discover models<");
    expect(html).toContain('data-runtime-setup-field="prompt-cache"');
    expect(html).not.toContain("OpenAI");
    const openai = renderConnectionFields(formState({ providers: [{ id: "openai", label: "OpenAI", requiresApiKey: true }], provider: "openai" }));
    expect(openai).toContain('placeholder="Enter your OpenAI API key"');
    expect(openai).not.toContain("inspect-model-connection");
  });

  test("distinguishes hosted API keys from an existing Ollama server", () => {
    const html = renderProviderChoices({ provider: "", providers: [
      { id: "anthropic", label: "Anthropic" }, { id: "openai", label: "OpenAI" }, { id: "ollama", label: "Ollama" },
    ] });
    expect(html.match(/A hosted model using your API key/g)).toHaveLength(2);
    const ollama = html.split("<label").find((option: string) => option.includes('value="ollama"'));
    expect(ollama).toContain("Ollama runs the model");
    expect(ollama).not.toContain("API key");
  });

  test("suggests the provider's context window only while the operator has not typed one", () => {
    const state = { defaultContextWindowTokens: "32768", contextWindowTokens: "32768" };
    suggestSetupContext(state, "anthropic");
    expect(state.contextWindowTokens).toBe("200000");
    suggestSetupContext(state, "openai");
    expect(state.contextWindowTokens).toBe("256000");
    editSetupContext(state, "65536");
    suggestSetupContext(state, "anthropic");
    expect(state.contextWindowTokens).toBe("65536");
  });

  test("requires an explicit embedding choice for any chat provider that cannot embed", () => {
    expect(["openai", "ollama", "llamacpp", "anthropic", "openai-chatgpt"].map(isEmbeddingProviderType))
      .toEqual([true, true, true, false, false]);
  });

  test("offers a new Anthropic connection, an editable key binding and a readable name", () => {
    expect(isNewModelProviderChoice("new:anthropic")).toBe(true);
    expect(isNewModelProviderChoice("new:unknown")).toBe(false);
    expect(providerEditFields("anthropic")).toEqual(["apiKeyEnv"]);
    expect(modelSelectorOptions([{ id: "claude", provider: "anthropic", providerId: "anthropic" }])[0])
      .toMatchObject({ providerLabel: "Anthropic", usingChatgptPlan: false });
  });

  test("keeps the cache option on an Anthropic profile and removes it on a provider without caching", () => {
    const dashboard = { files: { runtime: { config: { models: { providers: { claude: { type: "anthropic" }, local: { type: "ollama" } } } } } } };
    const file = (provider: string) => ({ kind: "model", id: "m", config: { provider, options: { prompt_cache_options: { mode: "implicit" } } as Record<string, unknown> } });
    const anthropic = file("claude");
    expect(renderModelPromptCache(anthropic, dashboard)).toContain("checked");
    cleanupModelPromptCache(anthropic, dashboard, ["provider"]);
    expect(anthropic.config.options).toEqual({ prompt_cache_options: { mode: "implicit" } });
    const local = file("local");
    expect(renderModelPromptCache(local, dashboard)).toBe("");
    cleanupModelPromptCache(local, dashboard, ["provider"]);
    expect(local.config).not.toHaveProperty("options");
  });
});
