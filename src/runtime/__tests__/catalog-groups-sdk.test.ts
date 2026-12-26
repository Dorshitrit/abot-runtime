import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, expectTypeOf, onTestFinished, test } from "vitest";
import {
  ABOT_RUNTIME_EXTENSION,
  AGENT_PLUGIN_MANIFEST_SCHEMA,
  CoreCatalogGroup,
  type AgentPluginCapabilityManifest,
  type AgentPluginManifest,
  type ToolCatalogGroup,
  type ToolDefinition,
  type ToolModuleRequestPreparation,
  type ToolCapabilityDiscovery,
  type ToolAvailabilityEntry,
} from "../../plugin-sdk/index.js";
import { parseToolDefinition } from "../../capabilities/tool-definition-validator.js";
import { createRegisteredToolWorkerCapabilityProvider } from "../adapters/registered-tool-worker-capabilities.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { loadConfiguredRuntimePlugins, runtimePluginsToToolModules } from "../plugins/loader.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { loadPublicRuntimeConfig } from "./public-runtime-config-fixture.js";

test("plugin authors see catalog membership without native execution policy fields", () => {
  type Prepared = Parameters<ToolModuleRequestPreparation>[0][number];
  type Selected = Parameters<ToolCapabilityDiscovery>[0][number];
  expectTypeOf<ToolDefinition>().not.toHaveProperty("executionEffect");
  expectTypeOf<ToolAvailabilityEntry>().not.toHaveProperty("effect");
  expectTypeOf<Prepared["normalInvocation"]["operations"][number]>().not.toHaveProperty("effect");
  expectTypeOf<Selected["normalInvocation"]["operations"][number]>().not.toHaveProperty("effect");
});

function manifest(overrides: Partial<AgentPluginCapabilityManifest> = {}): AgentPluginManifest {
  return {
    $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
    name: "billing",
    version: "1.0.0",
    extensions: {
      [ABOT_RUNTIME_EXTENSION]: {
        version: 1,
        entrypoint: "./src/index.cjs",
        capabilities: {
          invoices: {
            description: "Look up invoices",
            skills: [],
            operations: {
              find_invoices: {
                summary: "Find outstanding invoices",
                approval: "request_policy",
                input: { type: "object", properties: {}, additionalProperties: false, required: [] },
              },
            },
            ...overrides,
          },
        },
      },
    },
  };
}

async function load(raw: AgentPluginManifest) {
  const rootDir = await mkdtemp(join(tmpdir(), "plugin-catalog-groups-"));
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
  const plugin = join(rootDir, "plugins", raw.name);
  await mkdir(join(plugin, "src"), { recursive: true });
  await writeFile(join(plugin, "plugin.json"), JSON.stringify(raw));
  await writeFile(join(plugin, "src/index.cjs"),
    'module.exports = { handlers: { invoices: async () => ({ ok: true, content: "Invoice" }) } };');
  const base = loadPublicRuntimeConfig([raw.name]);
  const config = { ...base, paths: { ...base.paths, rootDir, runtimeDir: join(rootDir, ".runtime") } };
  const modules = runtimePluginsToToolModules(loadConfiguredRuntimePlugins(config));
  const registry = createConfiguredToolRegistry(config, modules);
  const provider = createRegisteredToolWorkerCapabilityProvider({
    getRequestToolRegistry: () => registry,
    requestId: "sdk-request", sessionId: "sdk-session", toolPermissionMode: "ask",
    abortSignal: new AbortController().signal, nextApprovalId: () => "unused",
  });
  return { definition: registry.getDefinition("invoices")!, descriptor: provider.getDescriptors()[0]! };
}

test("publishes standard string IDs while keeping custom discovery groups open", async () => {
  expect(CoreCatalogGroup).toEqual({
    READ: "read", WRITE: "write", EXEC: "exec",
    SEARCH_LOCAL_DATA: "search_local_data", SEARCH_WEB: "search_web",
  });
  const catalogGroups: ToolCatalogGroup[] = [CoreCatalogGroup.SEARCH_LOCAL_DATA, "billing.invoices-v2"];
  const { definition, descriptor } = await load(manifest({ catalogGroups }));
  expect(definition.catalogGroups).toEqual(["search_local_data", "billing.invoices-v2"]);
  expect(descriptor).toMatchObject({ capabilityId: "find_invoices", catalogGroups });
  expect(descriptor).not.toHaveProperty("effect");
  expect(definition).not.toHaveProperty("executionEffect");
  expect(definition).not.toHaveProperty("routingCapability");
  expect(descriptor).not.toHaveProperty("routingCapability");
});

test.each(["read_only", "mixed", "mutating"])("discards legacy effect %s before registration", async effect => {
  const raw = manifest();
  Object.assign(raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!.operations.find_invoices!, { effect });
  const parsed = parseAgentPluginManifest(raw, raw.name);
  expect(parsed.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!.operations.find_invoices).not.toHaveProperty("effect");
  const { definition, descriptor } = await load(raw);
  expect(definition).not.toHaveProperty("executionEffect");
  expect(descriptor).not.toHaveProperty("effect");
});

test.each([null, "unknown", false, { name: "read_only" }])("rejects invalid legacy effect %j", effect => {
  const raw = manifest();
  Object.assign(raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!.operations.find_invoices!, { effect });
  expect(() => parseAgentPluginManifest(raw, raw.name)).toThrow(/effect/);
});

test.each(["mechanical_when_complete", "fused_with_selection"] as const)(
  "validates and discards legacy routing, roles and %s before registration",
  async controlsRefinement => {
    const current = await load(manifest());
    const metadata = { routingCapability: "semantic_lookup", developmentRoles: ["inspect", "verify"], controlsRefinement } as const;
    const raw = manifest(metadata);
    const parsed = parseAgentPluginManifest(raw, raw.name);
    expect(parsed.extensions[ABOT_RUNTIME_EXTENSION].capabilities).toEqual(
      parseAgentPluginManifest(manifest(), raw.name).extensions[ABOT_RUNTIME_EXTENSION].capabilities);
    expect(await load(raw)).toEqual(current);
    const plain = { name: "invoices", params: {}, pluginName: raw.name };
    expect(parseToolDefinition({ ...plain, ...metadata })).toEqual(parseToolDefinition(plain));
  },
);

test("preserves integer search priorities and rejects fractional values at the manifest boundary", () => {
  const prioritized = manifest();
  Object.assign(prioritized.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!.operations.find_invoices!, { priority: 9 });
  const parsed = parseAgentPluginManifest(prioritized, prioritized.name);
  expect(parsed.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!.operations.find_invoices!.priority).toBe(9);
  const raw = manifest();
  Object.assign(raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!.operations.find_invoices!, { priority: 1.5 });
  expect(() => parseAgentPluginManifest(raw, raw.name)).toThrow(/priority/);
});

test("rejects unsupported legacy roles at both input boundaries", () => {
  const raw = manifest();
  const developmentRoles = ["inspect", "anything"];
  Object.assign(raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!, { developmentRoles });
  expect(() => parseAgentPluginManifest(raw, raw.name)).toThrow(/developmentRoles/);
  expect(() => parseToolDefinition({ name: "invoices", params: {}, developmentRoles })).toThrow(/developmentRoles/);
});

test.each([null, "", false, "local_lookup"])("rejects invalid legacy metadata %j when supplied", value => {
  const raw = manifest();
  Object.assign(raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.invoices!, { routingCapability: value });
  expect(() => parseAgentPluginManifest(raw, raw.name)).toThrow(/routingCapability/);
  expect(() => parseToolDefinition({ name: "invoices", params: {}, routingCapability: value })).toThrow(/routingCapability/);
});

test.each([[], ["read", CoreCatalogGroup.READ], ["My Group"], ["x".repeat(129)]].map(catalogGroups => ({ catalogGroups })))(
  "validates built-in and custom IDs under the same rules $catalogGroups", ({ catalogGroups }) => {
    const raw = manifest({ catalogGroups });
    expect(() => parseAgentPluginManifest(raw, raw.name)).toThrow(/catalogGroups/);
    expect(() => parseToolDefinition({ name: "invoices", params: {}, catalogGroups })).toThrow(/catalogGroups/);
  },
);
