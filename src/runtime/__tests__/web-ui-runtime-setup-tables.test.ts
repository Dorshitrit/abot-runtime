import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createAgentDatabase } from "../../agent-database/index.js";
import { RuntimeSetupService } from "../../web-ui/local-runtime/runtime-setup-service.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { loadRuntimeConfig } from "../config.js";

const ea = "execution-agent-v1";
const sa = "supervisor-worker-v1";
const local = { provider: "ollama", model: "fixture-chat", deferActivation: true };
const hosted = { provider: "openai", model: "fixture-cloud", apiKey: "fixture-key", deferActivation: true };
let rootDir: string;
let configPath: string | undefined;
let setup: RuntimeSetupService;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "abot-profile-tables-"));
  configPath = undefined;
  vi.stubEnv("LLM_RUNTIME_CONFIG_FILE", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  setup = new RuntimeSetupService({
    rootDir,
    getConfigPath: () => configPath,
    configure: (path) => { configPath = path; },
    activate: async () => ({ status: "ready" }),
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(rootDir, { recursive: true, force: true });
});

const modelPath = () => join(rootDir, "local/models/default.config.json");
const savedProfile = async () => JSON.parse(await readFile(modelPath(), "utf8"));
const loaded = () => loadRuntimeConfig({ rootDir, configPath, env: {} });

async function clearProfileReferences() {
  const config = JSON.parse(await readFile(configPath!, "utf8"));
  config.models.profiles = {};
  await writeFile(configPath!, JSON.stringify(config));
}

test.each([
  { executionPolicy: ea, tablesAccess: "disabled" },
  { executionPolicy: sa, tablesAccess: "enabled" },
])("onboarding persists $tablesAccess for $executionPolicy without changing environment access", async (settings) => {
  const connection = { ...local, ...settings };
  const first = await setup.save(connection);
  expect(first.setup.existingModel).toMatchObject({ ...settings, profileId: "default" });
  expect((await setup.status()).existingModel?.effectiveExecutionPolicy).toBe(settings.executionPolicy);
  const expected = { policy: settings.executionPolicy, tables: settings.tablesAccess };
  expect((await savedProfile()).execution).toEqual(expected);
  const config = loaded();
  expect(config.modelExecutionPolicies?.default).toEqual(expected);
  expect(config.models?.profiles?.default).not.toHaveProperty("execution");
  const database = createAgentDatabase({
    environmentId: config.runtimeId, runtimeDirectory: config.paths.runtimeDir, withLock: withFileLock,
  });
  expect(await database.access()).toEqual({ enabled: false, revision: 0 });
  const grant = await database.changeAccess({ enabled: true, expectedRevision: 0 });
  await database.change({ kind: "notes", requestId: "seed", notes: "Private note", expectedRevision: 0 });
  const revision = first.setup.editableConnection!.revision;
  const edited = await setup.save({ ...local, contextWindowTokens: 65536, connectionRevision: revision });
  expect(edited.setup.existingModel).toMatchObject(settings);
  expect((await savedProfile()).execution).toEqual(expected);
  await expect(setup.save({ ...connection, tablesAccess: "default", connectionRevision: revision }))
    .rejects.toMatchObject({ code: "setup_configuration_changed" });
  expect((await savedProfile()).execution).toEqual(expected);
  const reset = await setup.save({
    ...local, tablesAccess: "default", connectionRevision: edited.setup.editableConnection!.revision,
  });
  expect(reset.setup.existingModel).not.toHaveProperty("tablesAccess");
  expect((await savedProfile()).execution).toEqual({ policy: settings.executionPolicy });
  expect(await database.access()).toEqual(grant);
  expect(JSON.stringify(reset)).not.toContain("Private note");
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes: "Private note" });
});

test("legacy local drafts inherit SA and remove an empty execution block on reset", async () => {
  const first = await setup.save({ ...local, tablesAccess: "enabled" });
  expect(first.setup.existingModel).toMatchObject({ effectiveExecutionPolicy: sa, tablesAccess: "enabled" });
  expect(first.setup.existingModel).not.toHaveProperty("executionPolicy");
  expect((await savedProfile()).execution).toEqual({ tables: "enabled" });
  await setup.save({ ...local, tablesAccess: "default", connectionRevision: first.setup.editableConnection!.revision });
  expect(await savedProfile()).not.toHaveProperty("execution");
});

test.each([null, 1, "on", true, { enabled: true }])("rejects invalid per-profile access %j", async (tablesAccess) => {
  await expect(setup.save({ ...local, tablesAccess })).rejects.toMatchObject({ code: "invalid_setup_tables_access" });
  await expect(savedProfile()).rejects.toMatchObject({ code: "ENOENT" });
});

test("EA follows environment access and cannot receive an explicit SA grant", async () => {
  await expect(setup.save({ ...local, executionPolicy: ea, tablesAccess: "enabled" }))
    .rejects.toMatchObject({ code: "invalid_setup_tables_access" });
  await expect(savedProfile()).rejects.toMatchObject({ code: "ENOENT" });
  const first = await setup.save({ ...hosted, tablesAccess: "disabled" });
  expect(first.setup.existingModel).toMatchObject({ effectiveExecutionPolicy: ea, tablesAccess: "disabled" });
  expect(first.setup.existingModel).not.toHaveProperty("executionPolicy");
  await expect(setup.save({
    ...hosted, tablesAccess: "enabled", connectionRevision: first.setup.editableConnection!.revision,
  })).rejects.toMatchObject({ code: "invalid_setup_tables_access" });
  expect((await savedProfile()).execution).toEqual({ policy: ea, tables: "disabled" });
});

test.each([
  { recover: false, old: "disabled", expected: "disabled" },
  { recover: false, old: "enabled", expected: undefined },
  { recover: true, old: "disabled", expected: "disabled" },
  { recover: true, old: "enabled", expected: undefined },
])("provider change retains only a denial (recovery=$recover, previous=$old)", async ({ recover, old, expected }) => {
  const first = await setup.save({ ...local, executionPolicy: sa, tablesAccess: old });
  if (recover) await clearProfileReferences();
  const switched = await setup.save({
    ...local, provider: "llamacpp", executionPolicy: sa,
    connectionRevision: recover ? undefined : first.setup.editableConnection!.revision,
  });
  expect(switched.setup.existingModel?.tablesAccess).toBe(expected);
  expect(loaded().modelExecutionPolicies?.default?.tables).toBe(expected);
});

test.each(["disabled", "default"] as const)("recovery previews only the retained Tables denial before EA saves %s", async (tablesAccess) => {
  await setup.save({ ...local, executionPolicy: sa, tablesAccess: "disabled" });
  await clearProfileReferences();
  const snapshot = await setup.status();
  expect(snapshot).toMatchObject({ status: "required", recoveryTablesAccess: "disabled" });
  expect(snapshot).not.toHaveProperty("existingModel");
  expect(snapshot).not.toHaveProperty("editableConnection");
  expect(JSON.stringify(snapshot)).not.toContain(local.model);
  const saved = await setup.save({ ...local, model: "replacement", executionPolicy: ea, tablesAccess });
  expect(saved.setup).not.toHaveProperty("recoveryTablesAccess");
  const expected = tablesAccess === "disabled" ? "disabled" : undefined;
  expect(saved.setup.existingModel?.tablesAccess).toBe(expected);
  expect(loaded().modelExecutionPolicies?.default?.tables).toBe(expected);
});

test.each([true, false])("a missing file previews a denial only if setup will recreate it (same target %s)", async (sameTarget) => {
  configPath = join(rootDir, "runtime.config.json");
  await setup.save({ ...local, executionPolicy: sa, tablesAccess: "disabled" });
  await rm(configPath);
  if (!sameTarget) configPath = undefined;
  const snapshot = await setup.status();
  expect(snapshot.configExists).toBe(false);
  expect(snapshot.recoveryTablesAccess).toBe(sameTarget ? "disabled" : undefined);
  expect(snapshot).not.toHaveProperty("editableConnection");
  const saved = await setup.save({ ...local, model: "replacement", executionPolicy: ea });
  expect(saved.setup.existingModel?.tablesAccess).toBe(snapshot.recoveryTablesAccess);
  expect(loaded().modelExecutionPolicies?.default?.tables).toBe(snapshot.recoveryTablesAccess);
});

test("only a matching receipt can supply a denial when a profile is missing", async () => {
  await setup.save({ ...local, executionPolicy: sa, tablesAccess: "enabled" });
  const receiptPath = configPath! + ".web-setup.json";
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  await clearProfileReferences();
  expect(await setup.status()).not.toHaveProperty("recoveryTablesAccess");
  receipt.modelConfig.execution.tables = "disabled";
  receipt.configPath = join(rootDir, "other.config.json");
  await writeFile(receiptPath, JSON.stringify(receipt));
  expect(await setup.status()).not.toHaveProperty("recoveryTablesAccess");
  await writeFile(receiptPath, "{");
  expect(await setup.status()).not.toHaveProperty("recoveryTablesAccess");
});

test("credential completion and a completed setup cannot re-enable an opted-out model", async () => {
  await setup.save({ ...hosted, deferActivation: false, tablesAccess: "disabled" });
  vi.stubEnv("OPENAI_API_KEY", "");
  await writeFile(join(rootDir, ".env"), "LLM_RUNTIME_CONFIG_FILE=" + configPath + "\n");
  await expect(setup.save({ ...hosted, tablesAccess: "default" }))
    .rejects.toMatchObject({ code: "setup_configuration_exists" });
  expect((await setup.status()).status).toBe("required");
  const completed = await setup.save(hosted);
  expect(completed.setup.status).toBe("ready");
  await expect(setup.save({ ...hosted, tablesAccess: "default" }))
    .rejects.toMatchObject({ code: "setup_configuration_exists" });
  expect((await savedProfile()).execution).toEqual({ policy: ea, tables: "disabled" });
});

test("a historical hosted profile reports the actual implicit route, not its provider default", async () => {
  await setup.save({ ...hosted, deferActivation: false });
  const model = await savedProfile();
  delete model.execution;
  await writeFile(modelPath(), JSON.stringify(model));
  expect((await setup.status()).existingModel).toMatchObject({ provider: "openai", effectiveExecutionPolicy: sa });
});
