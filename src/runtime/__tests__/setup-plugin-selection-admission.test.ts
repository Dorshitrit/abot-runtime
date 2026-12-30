import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { withConfigFileTransaction } from "../adapters/config-file-transaction.js";
import { loadRuntimeConfig } from "../config.js";
import { loadConfiguredRuntimePlugins } from "../plugins/loader.js";
import { getRuntimePluginSnapshot } from "../../web-ui/plugin-management-service.js";
import { RuntimeEnvironmentRegistry } from "../../web-ui/local-runtime/environment-registry.js";
import { PluginManagementRoutes } from "../../web-ui/local-runtime/plugin-management-routes.js";
import { RuntimeSetupService } from "../../web-ui/local-runtime/runtime-setup-service.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const selection = { pluginId: "local-search", enabled: false };

async function fixture() {
  const rootDir = await mkdtemp(join(tmpdir(), "setup-plugins-"));
  roots.push(rootDir);
  const configPath = join(rootDir, "local", "runtime.config.json");
  const getConfigPath = () => configPath;
  const registryOptions = { rootDir, configPath, defaultEnvironmentId: "prod" };
  const registry = new RuntimeEnvironmentRegistry(registryOptions);
  const activate = vi.fn(async () => ({ status: "ready" as const }));
  const setup = new RuntimeSetupService({
    rootDir, getConfigPath, configure: path => registry.configure(path), activate,
  });
  const connection = { provider: "ollama", model: "fixture-chat", deferActivation: true };
  const saved = await setup.save(connection);
  const revision = saved.setup.editableConnection!.revision;
  const state = { queued: false };
  function makeRoutes(owner: RuntimeEnvironmentRegistry) {
    const checkSetup = vi.fn(() => owner.requirePluginMutationIdle(state.queued, true));
    const routes = new PluginManagementRoutes({
      rootDir, getConfigPath, requireSetupSelectionIdle: checkSetup,
      requireMutationIdle: () => owner.requirePluginMutationIdle(state.queued),
    });
    return { routes, checkSetup };
  }
  return { ...makeRoutes(registry), rootDir, configPath, connection, revision, setup, state, registry,
    activate, restoredRoutes: () => makeRoutes(new RuntimeEnvironmentRegistry(registryOptions)).routes };
}

async function put(routes: PluginManagementRoutes, revision?: string | string[],
  body: Record<string, unknown> = selection, route = "runtime/plugins") {
  let status = 0;
  let payload: { error?: string; ok?: boolean; restartRequired?: boolean } = {};
  const headers = { host: "localhost:5177", "content-type": "application/json",
    ...(revision === undefined ? {} : { "x-abot-setup-revision": revision }) };
  const response = {
    setHeader: vi.fn(),
    writeHead: (value: number) => { status = value; },
    end: (text: string) => { payload = JSON.parse(text); },
  } as unknown as ServerResponse;
  await routes.handle({ method: "PUT", route, body, response, request: { headers, socket: {} } as IncomingMessage });
  return { status, payload };
}

test("fresh setup leaves system off and keeps an explicit opt-in across connection edits", async () => {
  const f = await fixture();
  const loaded = () => loadConfiguredRuntimePlugins(loadRuntimeConfig({
    rootDir: f.rootDir, configPath: f.configPath,
  })).map(plugin => plugin.id);
  const system = () => getRuntimePluginSnapshot(f).plugins.find(plugin => plugin.id === "system");

  expect(system()).toMatchObject({
    onboardingAvailable: true, pluginEnabled: false, selectedCapabilityCount: 0, state: "disabled",
  });
  const initial = loaded();
  expect(initial).not.toContain("system");
  expect(initial).toContain("exec");

  expect((await put(f.routes, f.revision, { pluginId: "system", enabled: true })).status).toBe(200);
  expect(system()).toMatchObject({ pluginEnabled: true, state: "enabled" });
  await f.setup.save({ ...f.connection, model: "edited-model", connectionRevision: f.revision });
  expect(system()).toMatchObject({ pluginEnabled: true, state: "enabled" });
  expect(loaded().sort()).toEqual([...initial, "system"].sort());
});

test("the saved setup revision can select a plugin and its capability before Apply and after reopening", async () => {
  const f = await fixture();
  const before = JSON.parse(await readFile(f.configPath, "utf8"));
  expect(await put(f.routes)).toMatchObject({ status: 409, payload: { error: "plugin_mutation_unavailable" } });
  expect(await put(f.routes, f.revision)).toMatchObject({ status: 200, payload: { ok: true } });
  const disabled = JSON.parse(await readFile(f.configPath, "utf8"));
  expect(disabled.plugins.disabledPluginIds).toContain("local-search");
  const reopened = f.restoredRoutes();
  expect((await put(reopened, f.revision, { ...selection, enabled: true })).status).toBe(200);
  expect((await put(reopened, f.revision, { ...selection, capabilityId: "local_search" })).status).toBe(200);
  const after = JSON.parse(await readFile(f.configPath, "utf8"));
  expect(after.plugins.disabledPluginIds ?? []).not.toContain("local-search");
  expect(after.plugins.deny).toContain("local-search.local_search");
  expect(after.models).toEqual(before.models);
  expect((await f.setup.status()).editableConnection?.revision).toBe(f.revision);
  expect(f.activate).not.toHaveBeenCalled();
});

test("an edited or finalized revision cannot write, and a queued request still blocks the current revision", async () => {
  const f = await fixture();
  const edited = await f.setup.save({ ...f.connection, model: "new-model", connectionRevision: f.revision });
  const revision = edited.setup.editableConnection!.revision;
  expect(revision).not.toBe(f.revision);
  const before = await readFile(f.configPath, "utf8");
  expect(await put(f.routes, f.revision)).toMatchObject({ status: 409, payload: { error: "setup_configuration_changed" } });
  f.state.queued = true;
  expect(await put(f.routes, revision)).toMatchObject({ status: 409, payload: { error: "plugin_runtime_busy" } });
  f.state.queued = false;
  expect(await f.setup.finalize(revision)).toBe(true);
  expect(await put(f.restoredRoutes(), revision)).toMatchObject({ status: 409, payload: { error: "setup_configuration_changed" } });
  expect(await readFile(f.configPath, "utf8")).toBe(before);
});

test("a setup header does not grant admission to plugin configuration or accept malformed revision values", async () => {
  const f = await fixture();
  const before = await readFile(f.configPath, "utf8");
  expect(await put(f.routes, f.revision, { settings: { timeoutMs: 30000 } }, "runtime/plugins/configuration/exec"))
    .toMatchObject({ status: 409, payload: { error: "plugin_mutation_unavailable" } });
  for (const invalid of ["", [f.revision, f.revision]]) {
    expect(await put(f.routes, invalid)).toMatchObject({ status: 400, payload: { error: "invalid_setup_revision" } });
  }
  expect(await readFile(f.configPath, "utf8")).toBe(before);
});

test("a selection waiting for the config lock rechecks the receipt against the winning config", async () => {
  const f = await fixture();
  let selectionWrite: ReturnType<typeof put> | undefined;
  await withConfigFileTransaction(f.configPath, async transaction => {
    selectionWrite = put(f.routes, f.revision);
    await vi.waitFor(() => expect(f.checkSetup).toHaveBeenCalled());
    // A simultaneous configuration editor replaces the referenced model while holding the real root lock.
    await transaction.write({ ...transaction.snapshot.config, models: { profiles: {} } });
  });
  expect(await selectionWrite).toMatchObject({ status: 409, payload: { error: "setup_configuration_changed" } });
  const stored = JSON.parse(await readFile(f.configPath, "utf8"));
  expect(stored.models).toEqual({ profiles: {} });
  expect(stored.plugins?.disabledPluginIds ?? []).not.toContain("local-search");
});
