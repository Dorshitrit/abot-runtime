import { describe, expect, test } from "vitest";

import { buildModelConfig, buildProviderConfig } from "../../../scripts/runtime-setup-files.js";
import {
  defaultProviderAddress, supportsProviderAddress, supportsProviderCredential,
} from "../../../scripts/runtime-setup-provider-options.js";
import {
  getModelProviderSetupDescriptor, listModelProviderSetupDescriptors, requireSupportedSetupModel,
} from "../../model-gateway/providers/setup-descriptors.js";
import { createBuiltInModelProviderAdapterRegistry } from "../../model-gateway/providers/registry.js";

const template = { contextWindowTokens: 32768, calibration: { "context.compact": { format: "json" } } };

describe("model provider setup descriptors", () => {
  test("describe every built-in provider adapter exactly once", () => {
    const adapters = createBuiltInModelProviderAdapterRegistry({ ollamaUrl: "http://127.0.0.1:11434" }).list().map(({ type }) => type);
    expect(listModelProviderSetupDescriptors().map(({ type }) => type).sort()).toEqual([...adapters].sort());
  });

  test("keep the address and credential rules of the existing providers", () => {
    expect(["ollama", "llamacpp", "openai", "openai-chatgpt", "anthropic", "future-adapter"].map((provider) => [
      provider, supportsProviderAddress(provider), defaultProviderAddress(provider), supportsProviderCredential(provider),
    ])).toEqual([
      ["ollama", true, "http://127.0.0.1:11434", false],
      ["llamacpp", true, "http://127.0.0.1:8080", true],
      ["openai", false, undefined, true],
      ["openai-chatgpt", false, undefined, false],
      ["anthropic", false, undefined, true],
      ["future-adapter", false, undefined, false],
    ]);
  });
});

describe("anthropic setup profile", () => {
  test("binds the provider to its own credential environment", () => {
    expect(buildProviderConfig("anthropic")).toEqual({ type: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" });
    expect(buildProviderConfig("openai")).toEqual({ type: "openai", apiKeyEnv: "OPENAI_API_KEY" });
    expect(buildProviderConfig("future-adapter")).toEqual({ type: "future-adapter" });
  });

  test("writes a usable hosted profile by default", () => {
    const profile = buildModelConfig(template, "anthropic", "claude-haiku-5-5");
    expect(profile).toMatchObject({
      label: "claude-haiku-5-5", provider: "anthropic", model: "claude-haiku-5-5",
      contextWindowTokens: 200_000,
      supportsThinking: true,
      capabilities: { inputModalities: ["text", "image"], outputModalities: ["text"] },
      execution: { policy: "execution-agent-v1" },
      context: { formatTokenAccounting: { mode: "estimate" } },
      calibration: { "context.compact": { format: "json", timeoutMs: 300_000 }, "toolPayload.raw": { timeoutMs: 300_000 } },
    });
    expect(profile).not.toHaveProperty("generation");
    expect(profile).not.toHaveProperty("options");
  });

  test("lets explicit setup choices override the defaults", () => {
    const profile = buildModelConfig(template, "anthropic", "claude-opus-5-5", 500_000, { supportsThinking: false, promptCache: true });
    expect(profile).toMatchObject({
      contextWindowTokens: 500_000, supportsThinking: false, options: { prompt_cache_options: { mode: "implicit" } },
    });
  });

  test("does not give other providers the anthropic defaults", () => {
    const openai = buildModelConfig(template, "openai", "fixture");
    expect(openai.contextWindowTokens).toBe(256_000);
    expect(openai).not.toHaveProperty("supportsThinking");
    expect(openai).not.toHaveProperty("capabilities");
  });

  test("rejects a model the adapter was not verified against, before anything is written", () => {
    expect(() => requireSupportedSetupModel("anthropic", "claude-sonnet-5"))
      .toThrow('Model "claude-sonnet-5" is not supported with the Anthropic provider. Supported models: claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5, claude-fable-5-2.');
    expect(() => requireSupportedSetupModel("anthropic", "claude-fable-5-2")).not.toThrow();
    expect(() => requireSupportedSetupModel("openai", "anything")).not.toThrow();
    expect(getModelProviderSetupDescriptor("anthropic")?.listsModelsWithCredential).toBe(true);
  });
});
