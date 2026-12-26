import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { loadRuntimeConfig } from "../config.js";
import { loadRequestRunnerConfig } from "../config/runner/loader.js";
import { createRequestModelPolicy } from "../config/runner/model-policy.js";
import { createInitRuntimeValidationFixture } from "./support/init-runtime-validation-fixture.js";

const rootDir = resolve(import.meta.dirname, "../../..");
const initScript = join(rootDir, "scripts", "init-runtime.ts");
const addModelScript = join(rootDir, "scripts", "add-runtime-model.ts");
const tsxCli = join(rootDir, "node_modules", "tsx", "dist", "cli.mjs");
const fixtures = createInitRuntimeValidationFixture(tmpdir());

function runScript(script: string, args: string[]) {
  return spawnSync(process.execPath, [tsxCli, script, ...args], {
    cwd: rootDir,
    encoding: "utf-8",
  });
}

function runInit(targetRoot: string, baseUrl?: string) {
  return runScript(initScript, [
    "--provider",
    "ollama",
    "--model",
    "local-model",
    ...(baseUrl ? ["--base-url", baseUrl] : []),
    "--root",
    targetRoot,
  ]);
}

function runAdd(targetRoot: string, args: string[]) {
  return runScript(addModelScript, [...args, "--root", targetRoot]);
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("expected a JSON object");
  }
  return value as Record<string, unknown>;
}

beforeAll(() =>
  fixtures.initializeSeed((root) => {
    const initialized = runInit(root);
    expect(initialized.status, initialized.stderr).toBe(0);
  }),
);
afterEach(fixtures.cleanupConsumers);
afterAll(fixtures.cleanupSeed);

describe("add-runtime-model", () => {
  it("adds an OpenAI provider and profile without changing the existing default", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    const existingModelPath = join(
      targetRoot,
      "local",
      "models",
      "default.config.json",
    );
    const customProfile = { ...await readJson(existingModelPath), generation: { temperature: 0.7 } };
    const existingModel = JSON.stringify(customProfile);
    await writeFile(existingModelPath, existingModel, "utf-8");
    const runnerPath = join(targetRoot, "local", "request-runner.config.json");
    const existingRunner = await readFile(runnerPath, "utf-8");

    const added = runAdd(targetRoot, [
      "--profile",
      "luna",
      "--provider",
      "openai",
      "--model",
      "gpt-5.6-luna",
    ]);

    expect(added.status, added.stderr).toBe(0);
    expect(added.stdout).toContain("provider: openai (added)");
    expect(added.stdout).toContain("default profile: unchanged");
    const runtime = await readJson(
      join(targetRoot, "local", "runtime.config.json"),
    );
    const models = asRecord(runtime.models);
    expect(asRecord(models.providers)).toEqual({
      ollama: { type: "ollama", baseUrl: "http://127.0.0.1:11434" },
      openai: { type: "openai", apiKeyEnv: "OPENAI_API_KEY" },
    });
    expect(asRecord(models.profiles)).toEqual({
      default: { configRef: "./models/default.config.json" },
      luna: { configRef: "./models/luna.config.json" },
    });
    expect(await readFile(existingModelPath, "utf-8")).toBe(existingModel);

    const runner = await readJson(runnerPath);
    expect(asRecord(asRecord(runner.models).defaults).profileId).toBe(
      "default",
    );
    expect(await readFile(runnerPath, "utf-8")).toBe(existingRunner);
    const luna = await readJson(
      join(targetRoot, "local", "models", "luna.config.json"),
    );
    expect(luna).toMatchObject({
      label: "gpt-5.6-luna",
      provider: "openai",
      model: "gpt-5.6-luna",
      execution: { policy: "execution-agent-v1" },
      context: { formatTokenAccounting: { mode: "estimate" } },
      calibration: {
        "context.compact": { format: "json", timeoutMs: 300_000 },
        "toolPayload.raw": { timeoutMs: 300_000 },
      },
    });
  });

  it("uses the new default for decisions and responses after local setup", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    const runnerPath = join(targetRoot, "local", "request-runner.config.json");
    const runnerBefore = await readJson(runnerPath);

    const added = runAdd(targetRoot, [
      "--profile",
      "luna",
      "--provider",
      "openai",
      "--model",
      "gpt-5.6-luna",
      "--default",
    ]);

    expect(added.status, added.stderr).toBe(0);
    const runner = await readJson(runnerPath);
    expect(runner).toEqual({
      ...runnerBefore,
      models: {
        ...asRecord(runnerBefore.models),
        defaults: {
          ...asRecord(asRecord(runnerBefore.models).defaults),
          profileId: "luna",
          steps: {
            "supervisor.response": "luna",
            "worker.result": "luna",
            "execution.response": "luna",
            "tool_payload.raw": "toolPayload.raw",
          },
        },
      },
    });
    expect(asRecord(asRecord(runner.models).defaults).profileId).toBe("luna");
    expect(runner.schemaVersion).toBe(2);
    expect(asRecord(runner.stepDefaults)).toEqual({ timeoutMs: 90_000 });
    const config = loadRuntimeConfig({
      rootDir: targetRoot,
      env: { LLM_RUNTIME_CONFIG_FILE: "local/runtime.config.json" },
    });
    const modelPolicy = createRequestModelPolicy({
      platformPolicy: config.models,
      runnerConfig: loadRequestRunnerConfig(config.requestRunner),
    });
    for (const modelStep of ["execution.decision", "execution.response", "supervisor.response", "worker.result"] as const) {
      const { profile } = resolveModelInvocation({ modelStep, modelPolicy, agentMode: "fast" });
      expect(profile).toMatchObject({ id: "luna", provider: "openai" });
    }
    const runtime = await readJson(
      join(targetRoot, "local", "runtime.config.json"),
    );
    expect(Object.keys(asRecord(asRecord(runtime.models).profiles))).toEqual([
      "default",
      "luna",
    ]);
  });

  it("follows a second default switch without rewriting custom, omitted or unrelated steps", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    const runnerPath = join(targetRoot, "local", "request-runner.config.json");
    const first = runAdd(targetRoot, [
      "--profile", "first", "--provider", "openai", "--model", "first-model", "--default",
    ]);
    expect(first.status, first.stderr).toBe(0);
    const runner = await readJson(runnerPath);
    const defaults = asRecord(asRecord(runner.models).defaults);
    defaults.steps = {
      "supervisor.response": "default",
      "execution.response": " first ",
      "execution.decision": "first",
      "tool_payload.raw": "toolPayload.raw",
    };
    await writeFile(runnerPath, JSON.stringify(runner));
    const second = runAdd(targetRoot, [
      "--profile", "second", "--provider", "anthropic", "--model", "claude-haiku-5-5", "--default",
    ]);
    expect(second.status, second.stderr).toBe(0);
    const updated = await readJson(runnerPath);
    expect(asRecord(updated.models).defaults).toEqual({
      profileId: "second",
      steps: {
        "supervisor.response": "default",
        "execution.response": "second",
        "execution.decision": "first",
        "tool_payload.raw": "toolPayload.raw",
      },
    });
  });

  it("updates a legacy v1 default without adding schema or step declarations", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    const runnerPath = join(targetRoot, "local", "request-runner.config.json");
    const publishedV1 = await readFile(
      join(
        rootDir,
        "src",
        "runtime",
        "__tests__",
        "fixtures",
        "public-v1.0.0",
        "request-runner.config.example.json",
      ),
      "utf-8",
    );
    await writeFile(runnerPath, publishedV1, "utf-8");
    const before = await readJson(runnerPath);

    const added = runAdd(targetRoot, [
      "--profile",
      "luna",
      "--provider",
      "openai",
      "--model",
      "gpt-5.6-luna",
      "--default",
    ]);

    expect(added.status, added.stderr).toBe(0);
    const runner = await readJson(runnerPath);
    expect(runner).toEqual({
      ...before,
      models: {
        ...asRecord(before.models),
        defaults: {
          ...asRecord(asRecord(before.models).defaults),
          profileId: "luna",
          steps: {
            ...asRecord(asRecord(asRecord(before.models).defaults).steps),
            "supervisor.response": "luna",
            "worker.result": "luna",
            "execution.response": "luna",
          },
        },
      },
    });
    expect(runner).not.toHaveProperty("schemaVersion");
    expect(asRecord(asRecord(runner.models).defaults).steps).not.toHaveProperty(
      "capability.controls",
    );
  });

  it("fails closed on a profile collision without changing any config", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    expect(
      runAdd(targetRoot, [
        "--profile",
        "luna",
        "--provider",
        "openai",
        "--model",
        "gpt-5.6-luna",
      ]).status,
    ).toBe(0);
    const paths = [
      join(targetRoot, "local", "runtime.config.json"),
      join(targetRoot, "local", "request-runner.config.json"),
      join(targetRoot, "local", "models", "default.config.json"),
      join(targetRoot, "local", "models", "luna.config.json"),
    ];
    const before = await Promise.all(
      paths.map((path) => readFile(path, "utf-8")),
    );

    const collision = runAdd(targetRoot, [
      "--profile",
      "luna",
      "--provider",
      "openai",
      "--model",
      "another-model",
      "--default",
    ]);

    expect(collision.status).toBe(1);
    expect(collision.stderr).toContain("no files were changed");
    await expect(
      Promise.all(paths.map((path) => readFile(path, "utf-8"))),
    ).resolves.toEqual(before);
  });

  it("rejects an unsupported runner version before --default changes files", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    const runtimePath = join(targetRoot, "local", "runtime.config.json");
    const runnerPath = join(targetRoot, "local", "request-runner.config.json");
    const runner = await readJson(runnerPath);
    await writeFile(
      runnerPath,
      `${JSON.stringify({ ...runner, schemaVersion: 3 }, null, 2)}\n`,
      "utf-8",
    );
    const before = await Promise.all([
      readFile(runtimePath, "utf-8"),
      readFile(runnerPath, "utf-8"),
    ]);

    const result = runAdd(targetRoot, [
      "--profile",
      "luna",
      "--provider",
      "openai",
      "--model",
      "gpt-5.6-luna",
      "--default",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "schemaVersion must be 2 or omitted for the legacy v1 format",
    );
    await expect(
      Promise.all([
        readFile(runtimePath, "utf-8"),
        readFile(runnerPath, "utf-8"),
      ]),
    ).resolves.toEqual(before);
    await expect(
      readFile(join(targetRoot, "local", "models", "luna.config.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a malformed supported runner config before --default changes files", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    const runtimePath = join(targetRoot, "local", "runtime.config.json");
    const runnerPath = join(targetRoot, "local", "request-runner.config.json");
    await writeFile(runnerPath, '{"schemaVersion":2}\n', "utf-8");
    const before = await Promise.all([
      readFile(runtimePath, "utf-8"),
      readFile(runnerPath, "utf-8"),
    ]);

    const result = runAdd(targetRoot, [
      "--profile",
      "luna",
      "--provider",
      "openai",
      "--model",
      "gpt-5.6-luna",
      "--default",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("context must be an object");
    await expect(
      Promise.all([
        readFile(runtimePath, "utf-8"),
        readFile(runnerPath, "utf-8"),
      ]),
    ).resolves.toEqual(before);
    await expect(
      readFile(join(targetRoot, "local", "models", "luna.config.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reuses an existing provider without replacing its configuration", async () => {
    const targetRoot = await fixtures.createConsumer();
    expect(
      runInit(targetRoot, "http://host.docker.internal:11434").status,
    ).toBe(0);

    const added = runAdd(targetRoot, [
      "--profile",
      "second-local",
      "--provider",
      "ollama",
      "--model",
      "another-local-model",
    ]);

    expect(added.status, added.stderr).toBe(0);
    expect(added.stdout).toContain("provider: ollama (kept)");
    const profile = await readJson(
      join(targetRoot, "local", "models", "second-local.config.json"),
    );
    expect(profile).toMatchObject({
      context: {
        tokenEstimation: {
          asciiCharactersPerToken: 3,
          nonAsciiBytesPerToken: 2,
          messageOverheadTokens: 6,
        },
      },
      calibration: {
        "context.compact": {
          format: "json",
        },
      },
    });
    expect(profile).not.toHaveProperty("generation");
    expect(asRecord(asRecord(profile.calibration)["context.compact"])).not.toHaveProperty("generation");
    expect(profile.supportsThinking).toBeUndefined();
    const runtime = await readJson(
      join(targetRoot, "local", "runtime.config.json"),
    );
    expect(asRecord(asRecord(runtime.models).providers)).toEqual({
      ollama: {
        type: "ollama",
        baseUrl: "http://host.docker.internal:11434",
      },
    });
  });
});

describe("add-runtime-model with the Anthropic provider", () => {
  it("adds the provider, a usable profile and the credential hint", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();

    const added = runAdd(targetRoot, [
      "--profile", "claude", "--provider", "anthropic", "--model", "claude-haiku-5-5", "--prompt-cache", "true",
    ]);

    expect(added.status, added.stderr).toBe(0);
    expect(added.stdout).toContain("provider: anthropic (added)");
    expect(added.stdout).toContain("credential: set ANTHROPIC_API_KEY in .env");
    const runtime = await readJson(join(targetRoot, "local", "runtime.config.json"));
    expect(asRecord(asRecord(runtime.models).providers).anthropic).toEqual({ type: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" });
    expect(await readJson(join(targetRoot, "local", "models", "claude.config.json"))).toMatchObject({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      contextWindowTokens: 200_000,
      supportsThinking: true,
      execution: { policy: "execution-agent-v1" },
      options: { prompt_cache_options: { mode: "implicit" } },
    });
  });

  it("rejects an unsupported model and a provider address without changing files", async () => {
    const targetRoot = await fixtures.createInitializedConsumer();
    const runtimePath = join(targetRoot, "local", "runtime.config.json");
    const before = await readFile(runtimePath, "utf-8");

    const unsupported = runAdd(targetRoot, ["--profile", "claude", "--provider", "anthropic", "--model", "claude-sonnet-5"]);
    expect(unsupported.status).toBe(1);
    expect(unsupported.stderr).toContain('Model "claude-sonnet-5" is not supported with the Anthropic provider');

    const withAddress = runAdd(targetRoot, [
      "--profile", "claude", "--provider", "anthropic", "--model", "claude-haiku-5-5", "--base-url", "http://127.0.0.1:9",
    ]);
    expect(withAddress.status).toBe(1);
    expect(await readFile(runtimePath, "utf-8")).toBe(before);
  });
});
