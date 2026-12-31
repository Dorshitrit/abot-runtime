import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runAddRuntimeModel } from "../../../scripts/add-runtime-model.js";
import { runInitRuntime } from "../../../scripts/init-runtime.js";
import { buildModelConfig } from "../../../scripts/runtime-setup-files.js";
import { parseModelSetupInput } from "../../web-ui/local-runtime/model-setup-input.js";
import { ModelSetupService } from "../../web-ui/local-runtime/model-setup-service.js";
import { isolatedProviderCredentialName } from "../../web-ui/local-runtime/provider-credential-identity.js";
import { parseRuntimeSetupInput } from "../../web-ui/local-runtime/runtime-setup-input.js";
import { RuntimeSetupService } from "../../web-ui/local-runtime/runtime-setup-service.js";
import { createManagedLlamaHandoff } from "../../web-ui/managed-llama/configuration-handoff.js";
import { loadRuntimeConfig } from "../config.js";

const ea = "execution-agent-v1";
const supervisor = "supervisor-worker-v1";
const local = { model: "local-model", provider: "ollama", deferActivation: true };
let rootDir: string;
let configPath: string | undefined;
let setup: RuntimeSetupService;
let models: ModelSetupService;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "abot-setup-policy-"));
  configPath = undefined;
  vi.stubEnv("LLM_RUNTIME_CONFIG_FILE", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  setup = new RuntimeSetupService({
    rootDir,
    getConfigPath: () => configPath,
    configure: (path) => { configPath = path; },
    activate: async () => ({ status: "ready" }),
  });
  models = new ModelSetupService({ rootDir, getConfigPath: () => configPath });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(rootDir, { recursive: true, force: true });
});

async function savedModel(profileId = "default") {
  return JSON.parse(await readFile(join(rootDir, "local/models", profileId + ".config.json"), "utf8"));
}

test.each(["ollama", "llamacpp"])("onboarding saves, restores and edits the %s route", async (provider) => {
  const connection = { ...local, provider };
  const first = await setup.save({ ...connection, executionPolicy: ea });
  expect(first.setup.existingModel?.executionPolicy).toBe(ea);
  expect((await setup.status()).existingModel?.executionPolicy).toBe(ea);
  expect((await savedModel()).execution).toEqual({ policy: ea });
  const edited = await setup.save({
    ...connection, contextWindowTokens: 65536,
    connectionRevision: first.setup.editableConnection!.revision,
  });
  expect(edited.setup.existingModel?.executionPolicy).toBe(ea);
  expect((await savedModel()).execution).toEqual({ policy: ea });
  const changed = await setup.save({
    ...connection, executionPolicy: supervisor,
    connectionRevision: edited.setup.editableConnection!.revision,
  });
  expect(changed.setup.existingModel?.executionPolicy).toBe(supervisor);
  expect((await savedModel()).execution).toEqual({ policy: supervisor });
  const config = loadRuntimeConfig({ rootDir, configPath });
  expect(config.modelExecutionPolicies?.default?.policy).toBe(supervisor);
  expect(config.models?.profiles?.default).not.toHaveProperty("execution");
});

test("changing providers clears an earlier local choice when no new route is sent", async () => {
  const first = await setup.save({ ...local, executionPolicy: ea });
  const switched = await setup.save({
    ...local, provider: "llamacpp", connectionRevision: first.setup.editableConnection!.revision,
  });
  expect(switched.setup.existingModel).not.toHaveProperty("executionPolicy");
  expect(await savedModel()).not.toHaveProperty("execution");
});

test("adding from a saved connection keeps sibling profiles and checks the full route on retry", async () => {
  await setup.save(local);
  const request = { providerId: "ollama", profileId: "second", model: local.model, executionPolicy: ea };
  await models.add(request);
  await models.add(request);
  await expect(models.add({ ...request, executionPolicy: supervisor })).rejects.toMatchObject({
    code: "model_profile_exists",
  });
  expect(await savedModel()).not.toHaveProperty("execution");
  expect((await savedModel("second")).execution).toEqual({ policy: ea });
});

test("managed llama.cpp saves the route independently for the new provider and its saved alias", async () => {
  await setup.save(local);
  vi.stubEnv(isolatedProviderCredentialName("my-server"), "");
  const handoff = createManagedLlamaHandoff("models", () => ({
    model: "managed-model", baseUrl: "http://127.0.0.1:8080", contextWindowTokens: 32768, apiKey: "fixture-key",
  }));
  await models.add(handoff({
    managedLlama: true, profileId: "first", newProvider: { id: "my-server", type: "llamacpp" }, executionPolicy: ea,
  }));
  await models.add({ profileId: "second", providerId: "my-server", model: "managed-model", executionPolicy: supervisor });
  expect((await savedModel("first")).execution).toEqual({ policy: ea });
  expect((await savedModel("second")).execution).toEqual({ policy: supervisor });
  expect((await savedModel("first")).provider).toBe("my-server");
});

test("completing a missing llama.cpp key cannot change the route without a revision", async () => {
  const key = isolatedProviderCredentialName("llamacpp");
  vi.stubEnv(key, "");
  const connection = { ...local, provider: "llamacpp", apiKey: "fixture-key", executionPolicy: ea };
  await setup.save(connection);
  vi.stubEnv(key, "");
  await writeFile(join(rootDir, ".env"), "LLM_RUNTIME_CONFIG_FILE=" + configPath + "\n");
  await expect(setup.save({ ...connection, executionPolicy: supervisor }))
    .rejects.toMatchObject({ code: "setup_configuration_changed" });
  const completed = await setup.save(connection);
  expect(completed.setup.status).toBe("ready");
  expect((await savedModel()).execution).toEqual({ policy: ea });
});

test.each(["ea", "", "unknown", null, 1, true, { policy: ea }])(
  "invalid route %j is rejected before either setup path writes",
  (executionPolicy) => {
    expect(() => parseRuntimeSetupInput({ ...local, executionPolicy })).toThrow("execution policy");
    expect(() => parseModelSetupInput({
      providerId: "llamacpp", model: "local-model", profileId: "test", executionPolicy,
    })).toThrow("execution policy");
  },
);

test("hosted providers keep their defaults and reject local setup options, including saved aliases", async () => {
  expect(() => parseRuntimeSetupInput({ ...local, provider: "openai", executionPolicy: supervisor }))
    .toThrow("Ollama and llama.cpp");
  expect(buildModelConfig({}, "openai", "cloud-model").execution).toEqual({ policy: ea });
  await setup.save({ ...local, provider: "openai", apiKey: "fixture-key" });
  await expect(models.add({
    profileId: "invalid", providerId: "openai", model: "cloud-model", executionPolicy: supervisor,
  })).rejects.toMatchObject({ code: "invalid_model_execution_policy" });
  await expect(models.add({
    profileId: "invalid", newProvider: { id: "ollama", type: "openai" }, model: "cloud-model", executionPolicy: supervisor,
  })).rejects.toMatchObject({ code: "invalid_model_execution_policy" });
  await expect(savedModel("invalid")).rejects.toMatchObject({ code: "ENOENT" });
});

test("init and add-model support an optional execution policy on each local profile", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const common = ["--root", rootDir, "--model", "local-model"];
  await expect(runInitRuntime([...common, "--provider", "openai", "--execution-policy", supervisor]))
    .rejects.toThrow("Ollama and llama.cpp");
  await expect(runInitRuntime([...common, "--provider", "ollama", "--execution-policy=invalid"]))
    .rejects.toThrow("execution policy");
  await runInitRuntime([...common, "--provider", "llamacpp", "--execution-policy", ea]);
  await runAddRuntimeModel([...common, "--provider", "ollama", "--profile", "other", "--execution-policy=" + supervisor]);
  await runAddRuntimeModel([...common, "--provider", "ollama", "--profile", "legacy"]);
  expect((await savedModel()).execution).toEqual({ policy: ea });
  expect((await savedModel("other")).execution).toEqual({ policy: supervisor });
  expect(await savedModel("legacy")).not.toHaveProperty("execution");
});
