import { scopeToolRegistry } from "../automations/agent-tool-scope.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { parseToolNormalInvocationForDefinition } from "../../capabilities/normal-invocation/index.js";
import {
  ABOT_RUNTIME_EXTENSION,
  AGENT_PLUGIN_MANIFEST_SCHEMA,
  LOCAL_NAME_SEARCH_PROTOCOL,
  LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH,
  type AgentPluginManifest,
} from "../../plugin-sdk/index.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { loadConfiguredRuntimePlugins, runtimePluginsToToolModules } from "../plugins/loader.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { loadPublicRuntimeConfig } from "./public-runtime-config-fixture.js";

const query = { type: "string", minLength: 1, maxLength: LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } as const;
const path = { type: "string", minLength: 1, maxLength: 4096 } as const;
const binding = {
  operationId: "lookup", param: "path", base: "worker_working_directory", default: ".",
} as const;
const input = {
  type: "object", properties: { query }, additionalProperties: false, required: ["query"],
} as const;
const lookup = {
  summary: "Locate a record", protocol: LOCAL_NAME_SEARCH_PROTOCOL, input,
  approval: "always", fixedParams: { namesOnly: true }, selectionControlIds: ["query"],
} as const;

function plugin(withPath = false): AgentPluginManifest {
  return {
    $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "archive", version: "1.0.0",
    extensions: {
      [ABOT_RUNTIME_EXTENSION]: {
        version: 1, entrypoint: "./index.cjs",
        capabilities: {
          records: {
            description: "Archive records", skills: [], catalogGroups: ["archive"],
            ...(withPath ? { runtimePathBindings: [binding] } : {}),
            operations: {
              lookup: withPath ? { ...lookup, input: { ...input, properties: { query, path } } } : lookup,
              ordinary: { summary: "Inspect a record", approval: "request_policy", input },
            },
          },
        },
      },
    },
  };
}

test.each([false, true])("external lookup protocol survives loading and discovery (path=%s)", async withPath => {
  const rootDir = await mkdtemp(join(tmpdir(), "external-lookup-"));
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
  const dir = join(rootDir, "plugins", "archive");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugin.json"), JSON.stringify(plugin(withPath)));
  await writeFile(join(dir, "index.cjs"),
    'module.exports = { handlers: { records: async () => ({ ok: true, content: "[]" }) } };');
  const base = loadPublicRuntimeConfig(["archive"]);
  const config = { ...base, paths: { ...base.paths, rootDir, runtimeDir: join(rootDir, ".runtime") } };
  const modules = runtimePluginsToToolModules(loadConfiguredRuntimePlugins(config));
  const registry = createConfiguredToolRegistry(config, modules);
  const [registered] = registry.listNormalInvocations!();
  expect(registered.contract.operations[0]).toMatchObject({ ...lookup, operationId: "lookup" });
  expect(registered.contract.operations[1]).not.toHaveProperty("protocol");
  expect(registered.definition.runtimePathBindings).toEqual(withPath ? [binding] : undefined);
  const [discovered] = await registry.discoverOperations!();
  expect(discovered.contract).toEqual(registered.contract);
  const scoped = scopeToolRegistry(registry, [
    { toolName: "records", contractVersion: 1, operationId: "ordinary" },
    { toolName: "records", contractVersion: 1, operationId: "lookup" },
  ], new WeakMap(), new Map(), () => {}, invoke => invoke());
  const [selected] = scoped.listNormalInvocations!();
  expect(selected.contract.operations.map(op => op.operationId)).toEqual(["ordinary"]);
  expect(selected.definition.runtimePathBindings).toBeUndefined();
  expect(parseToolNormalInvocationForDefinition(selected.definition, selected.contract)).toEqual(selected.contract);
});

test.each([
  { protocol: "unknown" }, { protocol: null }, { effect: "mutating" },
  { selectionControlIds: ["path"] }, { fixedParams: { path: "elsewhere" } },
  { fixedParams: { " path ": "elsewhere" } },
  { payload: {} }, { attachmentInput: {} },
  { input: { ...input, required: [] } },
  { input: { ...input, properties: { query: { ...query, maxLength: 60 } } } },
  { input: { ...input, properties: { query, path } } },
  { input: { ...input, properties: { query, target: path } } },
])("rejects invalid name lookup declarations %j", overrides => {
  const raw = plugin();
  const operations = raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.records!.operations;
  Object.assign(operations, { lookup: { ...lookup, ...overrides } });
  expect(() => parseAgentPluginManifest(raw, raw.name)).toThrow(/protocol/);
});

test("retired declarations do not affect protocol eligibility or selection", () => {
  const raw = plugin();
  const operations = raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.records!.operations;
  Object.assign(operations, { lookup: {
    ...lookup, resultReferences: [{ dataField: "label", consumerOperationId: "ordinary", inputParam: "query" }],
  } });
  expect(parseAgentPluginManifest(raw, raw.name)).toStrictEqual(parseAgentPluginManifest(plugin(), raw.name));
});

test("native operations cannot opt writes into name lookup or rebind the query", () => {
  const definition = { name: "records", params: { query: "string", namesOnly: "boolean" } };
  const operation = { operationId: "lookup", ...lookup };
  expect(() => parseToolNormalInvocationForDefinition(definition,
    { version: 1, operations: [{ ...operation, effect: "mixed" }] })).toThrow(/protocol/);
  expect(() => parseToolNormalInvocationForDefinition(
    { ...definition, runtimePathBindings: [{ ...binding, param: "query" }] },
    { version: 1, operations: [operation] },
  )).toThrow(/protocol/);
});

test("one tool cannot be counted as two data sources", () => {
  const manifest = plugin();
  const extension = manifest.extensions[ABOT_RUNTIME_EXTENSION];
  const operations = extension.capabilities.records!.operations;
  expect(() => parseAgentPluginManifest({
    ...manifest, extensions: { [ABOT_RUNTIME_EXTENSION]: { ...extension, capabilities: {
      records: { ...extension.capabilities.records, operations: { ...operations, otherLookup: lookup } },
    } } },
  }, manifest.name)).toThrow(/only one local name search/);
});
