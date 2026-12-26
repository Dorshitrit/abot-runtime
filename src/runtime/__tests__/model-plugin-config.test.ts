import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { loadRuntimeConfig, RUNTIME_CONFIG_JSON_SCHEMA, RUNTIME_CONFIG_SCHEMA_FIELDS } from "../config.js";
import { resolveModelSelection } from "../model/model-selection.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function loadProfile(
  profile: Record<string, unknown>,
  options: { referenced?: boolean; inline?: Record<string, unknown> } = {},
) {
  const rootDir = await mkdtemp(join(tmpdir(), "runtime-model-plugin-config-"));
  roots.push(rootDir);
  const materialized = {
    provider: "local",
    model: "model:test",
    contextWindowTokens: 32_768,
    ...profile,
  };
  await writeFile(join(rootDir, "model.json"), JSON.stringify(materialized));
  await writeFile(
    join(rootDir, "runner.json"),
    JSON.stringify({
      schemaVersion: 2,
      models: { defaults: { profileId: "selected", steps: {} } },
      context: {
        outputReserveTokens: 4096,
        safetyReserveTokens: 1200,
        attachmentReserveTokens: 1024,
      },
      stepDefaults: { timeoutMs: 90_000 },
      steps: {},
    }),
  );
  await writeFile(
    join(rootDir, "runtime.config.json"),
    JSON.stringify({
      requestRunner: { configRef: "./runner.json" },
      plugins: { deny: ["globally-denied"] },
      models: {
        providers: { local: { type: "ollama" } },
        profiles: {
          selected: options.referenced
            ? { configRef: "./model.json", ...options.inline }
            : materialized,
        },
      },
    }),
  );
  return loadRuntimeConfig({ rootDir, env: {} });
}

describe("model profile Tables settings", () => {
  test.each([false, true])("applies the Tables switch to the primary profile, configRef=%s", async referenced => {
    for (const { policy, tables, expected } of [
      { policy: undefined, tables: undefined, expected: undefined },
      { policy: undefined, tables: "enabled", expected: "enabled" },
      { policy: undefined, tables: "disabled", expected: "disabled" },
      { policy: "supervisor-worker-v1", tables: undefined, expected: undefined },
      { policy: "supervisor-worker-v1", tables: "enabled", expected: "enabled" },
      { policy: "supervisor-worker-v1", tables: "disabled", expected: "disabled" },
      { policy: "execution-agent-v1", tables: undefined, expected: undefined },
      { policy: "execution-agent-v1", tables: "enabled", expected: undefined },
      { policy: "execution-agent-v1", tables: "disabled", expected: "disabled" },
    ]) {
      const config = await loadProfile({ execution: { policy, tables } }, { referenced });
      const { execution } = resolveModelSelection({
        agentMode: "reasoning",
        modelPreference: { profileId: "selected", scope: "all" },
        modelPolicy: config.models,
        modelExecutionPolicies: config.modelExecutionPolicies,
      });
      expect(config.modelExecutionPolicies?.selected?.tables).toBe(expected);
      expect(execution.tables).toBe(expected);
      expect(execution.policy).toBe(policy ?? "supervisor-worker-v1");
      expect(execution.source).toBe(policy ? "model_profile" : "default");
      expect(config.models?.profiles?.selected).not.toHaveProperty("execution");
      expect(config.models?.profiles?.selected).not.toHaveProperty("tables");
    }
  });

  test.each([false, true])("rejects unsupported Tables settings, configRef=%s", async referenced => {
    await expect(loadProfile({ execution: { tables: "unknown" } }, { referenced }))
      .rejects.toThrow("execution.tables must be one of: enabled, disabled");
  });

  test.each([
    { inline: { policy: "execution-agent-v1" }, expected: { policy: "execution-agent-v1", tables: "disabled" } },
    { inline: { policy: "supervisor-worker-v1" }, expected: { policy: "supervisor-worker-v1", tables: "disabled" } },
    { inline: { tables: "enabled" }, expected: { policy: "execution-agent-v1" } },
    { inline: {}, expected: undefined },
  ])("resolves the referenced opt-out with inline execution $inline", async ({ inline, expected }) => {
    const config = await loadProfile(
      { execution: { policy: "execution-agent-v1", tables: "disabled" } },
      { referenced: true, inline: { execution: inline } },
    );
    expect(config.modelExecutionPolicies?.selected).toEqual(expected);
  });

  test.each([
    { inline: { policy: "supervisor-worker-v1" }, expected: { policy: "supervisor-worker-v1", tables: "enabled" } },
    { inline: { policy: "execution-agent-v1" }, expected: { policy: "execution-agent-v1" } },
    { inline: { tables: "disabled" }, expected: { tables: "disabled" } },
    { inline: {}, expected: undefined },
  ])("resolves the referenced opt-in after merging inline execution $inline", async ({ inline, expected }) => {
    const config = await loadProfile(
      { execution: { tables: "enabled" } },
      { referenced: true, inline: { execution: inline } },
    );
    expect(config.modelExecutionPolicies?.selected).toEqual(expected);
  });

  test("allows an inline opt-in while retaining the referenced policy", async () => {
    const config = await loadProfile(
      { execution: { policy: "supervisor-worker-v1", tables: "disabled" } },
      { referenced: true, inline: { execution: { tables: "enabled" } } },
    );
    expect(config.modelExecutionPolicies?.selected).toEqual({
      policy: "supervisor-worker-v1", tables: "enabled",
    });
  });

  test("keeps Tables access scoped to the selected profile", () => {
    const { execution } = resolveModelSelection({
      agentMode: "reasoning",
      modelPreference: { profileId: "other", scope: "main" },
      modelPolicy: {
        profiles: { selected: { model: "first" }, other: { model: "second" } },
        defaults: { profileId: "selected" },
      },
      modelExecutionPolicies: { selected: { tables: "enabled" } },
    });
    expect(execution.primaryProfileId).toBe("other");
    expect(execution.tables).toBeUndefined();
  });

  test("advertises only the binary Tables switch", () => {
    expect(RUNTIME_CONFIG_JSON_SCHEMA).toHaveProperty(
      "properties.models.properties.profiles.additionalProperties.properties.execution.properties.tables",
      { type: "string", enum: ["enabled", "disabled"], description: expect.any(String) },
    );
    expect(RUNTIME_CONFIG_SCHEMA_FIELDS).toContainEqual(expect.objectContaining({
      path: "models.profiles.<profileId>.execution.tables", type: "non-empty-string",
    }));
  });
});

describe("model profile plugin configuration", () => {
  test.each([false, true])(
    "loads runtime-only deny selectors with configRef=%s",
    async (referenced) => {
      const config = await loadProfile(
        {
          plugins: { deny: ["memory", " filesystem.read_file ", "memory", ""] },
          execution: { policy: "execution-agent-v1" },
        },
        { referenced },
      );
      expect(config.modelExecutionPolicies).toEqual({
        selected: {
          policy: "execution-agent-v1",
          plugins: { deny: ["filesystem.read_file", "memory"] },
        },
      });
      expect(config.models?.profiles?.selected).not.toHaveProperty("plugins");
      expect(config.models?.profiles?.selected).not.toHaveProperty("execution");
      expect(config.plugins?.deny).toEqual(["globally-denied"]);
    },
  );

  test("captures deny without opting into a different execution policy", async () => {
    const config = await loadProfile({ plugins: { deny: ["memory"] } });
    expect(config.modelExecutionPolicies).toEqual({
      selected: { plugins: { deny: ["memory"] } },
    });
  });

  test.each([false, true])("retains the retired Code Mode flag on old profiles with configRef=%s", async (referenced) => {
    const config = await loadProfile({
      plugins: { codeMode: true, deny: ["web"] },
      execution: { policy: "execution-agent-v1" },
    }, { referenced });
    expect(config.modelExecutionPolicies?.selected).toEqual({
      policy: "execution-agent-v1", plugins: { codeMode: true, deny: ["web"] },
    });
    expect(config.models?.profiles?.selected).not.toHaveProperty("plugins");
  });

  test.each([undefined, {}, { deny: [] }, { codeMode: false }])(
    "does not add runtime policy for unrestricted plugins %j",
    async (plugins) => {
      const config = await loadProfile(
        plugins === undefined ? {} : { plugins },
      );
      expect(config.modelExecutionPolicies).toBeUndefined();
    },
  );

  test.each([{ deny: ["exec"] }, { deny: [] }])(
    "retains inline configRef replacement semantics for %j",
    async ({ deny }) => {
      const config = await loadProfile(
        { plugins: { deny: ["memory"] } },
        {
          referenced: true,
          inline: { plugins: { deny } },
        },
      );
      expect(
        config.modelExecutionPolicies?.selected?.plugins?.deny ?? [],
      ).toEqual(deny);
    },
  );

  test.each([
    { plugins: "memory", error: "plugins must be an object" },
    { plugins: { codeMode: "true" }, error: "plugins.codeMode must be a boolean" },
    {
      plugins: { deny: "memory" },
      error: "plugins.deny must be an array of strings",
    },
    { plugins: { deny: [1] }, error: "plugins.deny must contain only strings" },
    {
      plugins: { allow: ["*"] },
      error: "plugins.allow is not a supported configuration field",
    },
    {
      plugins: { enabled: false },
      error: "plugins.enabled is not a supported configuration field",
    },
  ])(
    "rejects unsupported referenced profile plugins: $error",
    async ({ plugins, error }) => {
      await expect(
        loadProfile({ plugins }, { referenced: true }),
      ).rejects.toThrow(error);
    },
  );

  test("advertises request-level plugin settings in the profile schema", () => {
    expect(RUNTIME_CONFIG_JSON_SCHEMA).toHaveProperty(
      "properties.models.properties.profiles.additionalProperties.properties.plugins",
      {
        type: "object",
        description: expect.any(String),
        additionalProperties: false,
        properties: {
          codeMode: { type: "boolean", default: false, deprecated: true, description: expect.stringContaining("Deprecated") },
          deny: {
            type: "array",
            items: { type: "string" },
            description: expect.any(String),
          },
        },
      },
    );
  });
});
