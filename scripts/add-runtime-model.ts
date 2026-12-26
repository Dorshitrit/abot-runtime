import {
  mergeRuntimeModelAddition,
  parseRuntimeModelProfileId,
} from "./runtime-model-addition.js";
import { supportsProviderAddress } from "./runtime-setup-provider-options.js";
import { modelProviderCredentialEnvironment, requireSupportedSetupModel } from "../src/model-gateway/providers/setup-descriptors.js";
import { requirePackagedSetupProvider } from "../src/cli/setup-provider-validation.js";
import { warnSavedOllamaModel } from "../src/cli/setup-model-warning.js";
import { parseSetupCommandOptions, requireSetupCommandProviderOptions, type SetupCommandOptions } from "./runtime-setup-command-options.js";
import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseRequestRunnerConfig } from "../src/runtime/config/runner/versioned-config.js";
import { MODEL_STEPS } from "../src/shared/model-steps.js";

import {
  buildModelConfig,
  buildProviderConfig,
  isRecord,
  parseBaseUrl,
  parseProvider,
  readJsonObject,
  resolveRuntimePackageRoot,
  writeJsonObject,
  type JsonObject,
  type Provider,
} from "./runtime-setup-files.js";
import {
  getAddModelUsage,
  getMissingInitializationInstruction,
  getRestartInstruction,
  type RuntimeSetupCommandMode,
} from "./runtime-setup-presentation.js";

type AddModelOptions = SetupCommandOptions & Readonly<{
  rootDir: string;
  provider: Provider;
  model: string;
  profile: string;
  baseUrl?: string;
  setDefault: boolean;
}>;

type RunAddRuntimeModelOptions = Readonly<{
  commandMode?: RuntimeSetupCommandMode;
}>;

const RUNTIME_CONFIG_FILE = "local/runtime.config.json";
const REQUEST_RUNNER_CONFIG_FILE = "local/request-runner.config.json";
const MODEL_TEMPLATE_FILE = "examples/models/default.config.json";

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1]?.trim();
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseArgs(
  argv: string[],
  commandMode: RuntimeSetupCommandMode,
): AddModelOptions {
  const shared = parseSetupCommandOptions(argv);
  argv = shared.argv;
  let rootDir = process.cwd();
  let provider: Provider | undefined;
  let model: string | undefined;
  let profile: string | undefined;
  let baseUrl: string | undefined;
  let setDefault = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--default") {
      setDefault = true;
      continue;
    }
    if (arg === "--provider") {
      provider = parseProvider(requireValue(argv, index, "--provider"));
      index += 1;
      continue;
    }
    if (arg.startsWith("--provider=")) {
      provider = parseProvider(arg.slice("--provider=".length));
      continue;
    }
    if (arg === "--model") {
      model = requireValue(argv, index, "--model");
      index += 1;
      continue;
    }
    if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length).trim();
      if (!model) throw new Error("--model requires a value");
      continue;
    }
    if (arg === "--profile") {
      profile = parseRuntimeModelProfileId(
        requireValue(argv, index, "--profile"),
      );
      index += 1;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      profile = parseRuntimeModelProfileId(arg.slice("--profile=".length));
      continue;
    }
    if (arg === "--base-url") {
      baseUrl = parseBaseUrl(requireValue(argv, index, "--base-url"));
      index += 1;
      continue;
    }
    if (arg.startsWith("--base-url=")) {
      baseUrl = parseBaseUrl(arg.slice("--base-url=".length));
      continue;
    }
    if (arg === "--root") {
      rootDir = resolve(requireValue(argv, index, "--root"));
      index += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length).trim();
      if (!value) throw new Error("--root requires a path");
      rootDir = resolve(value);
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      printHelp(commandMode);
      process.exit(0);
    }
    throw new Error(`unknown argument: ${arg}`);
  }

  if (!provider) throw new Error("--provider is required");
  if (!model) throw new Error("--model is required");
  if (!profile) throw new Error("--profile is required");
  if (baseUrl && !supportsProviderAddress(provider)) {
    throw new Error("--base-url is supported only with --provider ollama or llamacpp");
  }
  requireSetupCommandProviderOptions(provider, shared);
  return { ...shared, rootDir, provider, model, profile, baseUrl, setDefault };
}

function printHelp(commandMode: RuntimeSetupCommandMode): void {
  console.log(
    [
      getAddModelUsage(commandMode),
      "",
      "Adds one model profile without replacing existing providers or profiles.",
      "--default also switches response steps that use the previous default. Other step mappings stay unchanged.",
    ].join("\n"),
  );
}

async function assertExists(
  path: string,
  label: string,
  commandMode: RuntimeSetupCommandMode,
): Promise<void> {
  try {
    await access(path, constants.F_OK);
  } catch {
    throw new Error(
      `${label} was not found; ${getMissingInitializationInstruction(commandMode)}`,
    );
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function readConfigMap(parent: JsonObject, key: string): JsonObject {
  const value = parent[key];
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${key} must be a JSON object`);
  return value;
}

function selectDefaultProfile(
  runnerConfig: JsonObject,
  runnerConfigPath: string,
  profile: string,
): JsonObject {
  const previous = parseRequestRunnerConfig(runnerConfig, runnerConfigPath).models.defaults;
  const models = readConfigMap(runnerConfig, "models");
  const defaults = readConfigMap(models, "defaults");
  // Compare normalized IDs but keep sparse and legacy files in their original shape.
  const steps = { ...readConfigMap(defaults, "steps") };
  for (const step of [
    MODEL_STEPS.SUPERVISOR_RESPONSE,
    MODEL_STEPS.WORKER_RESULT,
    MODEL_STEPS.EXECUTION_RESPONSE,
  ]) {
    if (Object.hasOwn(steps, step) && previous.steps[step] === previous.profileId) {
      steps[step] = profile;
    }
  }
  return {
    ...runnerConfig,
    models: {
      ...models,
      defaults: {
        ...defaults,
        profileId: profile,
        steps,
      },
    },
  };
}

export async function runAddRuntimeModel(
  argv: string[] = process.argv.slice(2),
  runOptions: RunAddRuntimeModelOptions = {},
): Promise<void> {
  const commandMode = runOptions.commandMode ?? "source";
  const options = parseArgs(argv, commandMode);
  requirePackagedSetupProvider(options.provider, commandMode);
  requireSupportedSetupModel(options.provider, options.model);
  const providerCredentialEnvironment = modelProviderCredentialEnvironment(options.provider);
  const runtimeConfigPath = join(options.rootDir, RUNTIME_CONFIG_FILE);
  const runnerConfigPath = join(options.rootDir, REQUEST_RUNNER_CONFIG_FILE);
  const modelConfigPath = join(
    options.rootDir,
    "local",
    "models",
    `${options.profile}.config.json`,
  );

  await assertExists(runtimeConfigPath, RUNTIME_CONFIG_FILE, commandMode);
  await assertExists(runnerConfigPath, REQUEST_RUNNER_CONFIG_FILE, commandMode);
  if (await pathExists(modelConfigPath)) {
    throw new Error(
      `model config already exists: local/models/${options.profile}.config.json; no files were changed`,
    );
  }

  const [runtimeConfig, runnerConfig, modelTemplate] = await Promise.all([
    readJsonObject(runtimeConfigPath),
    readJsonObject(runnerConfigPath),
    readJsonObject(
      join(resolveRuntimePackageRoot(import.meta.dirname), MODEL_TEMPLATE_FILE),
    ),
  ]);
  const nextRunnerConfig = options.setDefault
    ? selectDefaultProfile(runnerConfig, runnerConfigPath, options.profile)
    : runnerConfig;
  const merged = mergeRuntimeModelAddition(runtimeConfig, {
    profileId: options.profile,
    providerId: options.provider,
    provider: buildProviderConfig(options.provider, options.baseUrl, options.apiKeyEnv),
    profile: { configRef: `./models/${options.profile}.config.json` },
    baseUrl: options.baseUrl,
  });
  const modelConfig = buildModelConfig(
    modelTemplate,
    options.provider,
    options.model,
    options.contextWindowTokens,
    options.modelOptions,
    options.label,
  );

  await mkdir(dirname(modelConfigPath), { recursive: true });
  await writeJsonObject(modelConfigPath, modelConfig, { exclusive: true });
  await writeJsonObject(runtimeConfigPath, merged.config);
  if (options.setDefault) {
    await writeJsonObject(runnerConfigPath, nextRunnerConfig);
  }

  console.log(
    [
      "model added",
      `profile: ${options.profile}`,
      `provider: ${options.provider} (${merged.providerAdded ? "added" : "kept"})`,
      `model: ${options.model}`,
      `default profile: ${options.setDefault ? options.profile : "unchanged"}`,
      ...(providerCredentialEnvironment
        ? ["credential: set " + providerCredentialEnvironment + " in .env"]
        : []),
      ...(options.apiKeyEnv ? ["credential: set " + options.apiKeyEnv + " in .env"] : []),
      getRestartInstruction(commandMode),
    ].join("\n"),
  );
  await warnSavedOllamaModel({ commandMode, rootDir: options.rootDir, configPath: runtimeConfigPath, profileId: options.profile });
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedPath) {
  runAddRuntimeModel().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
