import { describe, expect, it, vi } from "vitest";
import type { ToolAvailabilityEntry, ToolModuleDeclaration } from "../../capabilities/tool-types.js";
import { parseToolDefinition } from "../../capabilities/tool-definition-validator.js";
import { buildToolAvailabilityBrief } from "../../plugin-sdk/tool-availability-brief.js";
import { buildToolAvailabilityOverview } from "../../plugin-sdk/tool-availability-overview.js";
import { resolveRegisteredToolCapabilityCatalog } from "../adapters/registered-tool-worker-capabilities/catalog.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { restrictToolRegistryToRequestMode } from "../capabilities/request-permission-tool-registry.js";
import { projectAvailableTools } from "../capabilities/tool-availability.js";
import { projectCapabilityBriefAtHeadroom } from "../context/capability-brief.js";
import { projectCapabilityCatalogGroups } from "../orchestration/capability-adapters/index.js";
import { discoverAgentPluginManifests } from "../plugins/manifest-discovery.js";
import { projectManifestRuntimeContract } from "../plugins/manifest-projection.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";

function pluginModules(name: string, capabilityIds: string[], omitDescription = false) {
  const discovered = discoverAgentPluginManifests(process.cwd())
    .find(({ manifest }) => manifest.name === name)!;
  const { description, ...legacyManifest } = discovered.manifest;
  const projection = projectManifestRuntimeContract({
    ...discovered,
    manifest: omitDescription ? legacyManifest : discovered.manifest,
  }, capabilityIds);
  const execute = vi.fn(async () => { throw new Error("unexpected_plugin_execution"); });
  const modules: ToolModuleDeclaration[] = projection.capabilities.map((capability) => ({
    ...capability,
    implementation: execute,
  }));
  const registry = createConfiguredToolRegistry(undefined, modules);
  return { description, modules, registry, execute,
    entries: projectAvailableTools(registry.listNormalInvocations?.())!,
  };
}

describe("plugin discovery metadata", () => {
  it("retains search keywords only for the opted-in capability and only for search", () => {
    const { registry, entries } = pluginModules("local-search", ["local_search"]);
    const registrations = registry.listNormalInvocations?.();
    const terms = ["documents", "locate", "grep"];
    const indexed = projectAvailableTools(registrations, "search")!;
    expect(indexed[0].summary).toBe([entries[0].summary, ...terms].join(" "));
    expect(projectAvailableTools(registrations, "delegation")).toEqual(entries);
    expect(terms.every(term => !JSON.stringify(entries).includes(term))).toBe(true);
    expect(projectAvailableTools(registrations)).toEqual(entries);
  });

  it("validates optional keywords at both the manifest and tool boundaries", () => {
    const { manifest } = discoverAgentPluginManifests(process.cwd())
      .find(({ manifest }) => manifest.name === "local-search")!;
    const { registry } = pluginModules(manifest.name, ["local_search"]);
    const definition = registry.listNormalInvocations!()[0].definition;
    const extension = manifest.extensions[ABOT_RUNTIME_EXTENSION];
    const parse = (searchKeywords: unknown) => parseAgentPluginManifest({
      ...manifest,
      extensions: { ...manifest.extensions, [ABOT_RUNTIME_EXTENSION]: { ...extension, capabilities: {
        local_search: { ...extension.capabilities.local_search, searchKeywords },
      } } },
    }, manifest.name);
    for (const invalid of ["word", [" "], [true], ["x".repeat(65)], Array(17).fill("word")]) {
      expect(() => parse(invalid)).toThrow(/searchKeywords/);
      expect(() => parseToolDefinition({ ...definition, searchKeywords: invalid })).toThrow(/searchKeywords/);
    }
    expect(parse(undefined).extensions[ABOT_RUNTIME_EXTENSION].capabilities.local_search)
      .not.toHaveProperty("searchKeywords");
    expect(parse([" folder ", "folder"]).extensions[ABOT_RUNTIME_EXTENSION].capabilities.local_search.searchKeywords)
      .toEqual(["folder"]);
  });

  it("preserves optional real manifest descriptions through repeated registry validation", () => {
    const current = pluginModules("system", ["system_targets", "system_command"]);
    const legacy = pluginModules("system", ["system_targets", "system_command"], true);
    expect(current.description).toEqual(expect.any(String));
    for (const entry of current.entries) {
      expect(entry).toMatchObject({ pluginName: "system", pluginDescription: current.description });
      expect(Object.isFrozen(entry)).toBe(true);
    }
    for (const entry of legacy.entries) {
      expect(entry.pluginName).toBe("system");
      expect(entry).not.toHaveProperty("pluginDescription");
    }
    expect(current.entries.map(({ pluginDescription: _description, ...entry }) => entry))
      .toEqual(legacy.entries);
    expect(resolveRegisteredToolCapabilityCatalog(current.registry, true).descriptors)
      .toEqual(resolveRegisteredToolCapabilityCatalog(legacy.registry, true).descriptors);
    expect(current.execute).not.toHaveBeenCalled();
    expect(legacy.execute).not.toHaveBeenCalled();
  });

  it("retains distinct plugins sharing a group and one plugin spanning multiple groups", () => {
    const exec = pluginModules("exec", ["exec_wait", "exec_cancel"]);
    const search = pluginModules("local-search", ["local_search"]);
    const configured = createConfiguredToolRegistry(undefined, [...exec.modules, ...search.modules]);
    // Delegation uses the supervisor catalog, without EA's name-only search operation.
    const registry = restrictToolRegistryToRequestMode(configured, "full_plus", undefined, "supervisor-worker-v1");
    const entries = projectAvailableTools(registry.listNormalInvocations?.())!;
    const readers = entries.filter(({ catalogGroups }) => catalogGroups.includes("read"));
    expect(new Set(readers.map(({ pluginName }) => pluginName)))
      .toEqual(new Set(["exec", "local-search"]));
    expect(new Set(entries.filter(({ pluginName }) => pluginName === "exec")
      .flatMap(({ catalogGroups }) => catalogGroups))).toEqual(new Set(["read", "write", "exec"]));
    for (const entry of entries) {
      const expected = entry.pluginName === "exec" ? exec.description : search.description;
      expect(entry.pluginDescription).toBe(expected);
    }
    const descriptors = resolveRegisteredToolCapabilityCatalog(registry, true).descriptors;
    const compact = projectCapabilityBriefAtHeadroom({
      entries, groups: projectCapabilityCatalogGroups(descriptors), headroom: 100_000,
    });
    expect(compact.message?.content.split("\n").slice(-2).join("\n")).toBe(
      `Tool groups: exec: exec [exec_cancel, exec_wait] | read: exec [exec_wait], local-search [local_search] | write: exec [exec_cancel, exec_wait]\nPlugin descriptions: exec: ${exec.description} | local-search: ${search.description}`,
    );
  });

  it("uses plugin discovery for delegation while preserving SDK model projections", () => {
    const { registry, entries } = pluginModules("system", ["system_targets", "system_command"]);
    const legacy: ToolAvailabilityEntry[] = entries.map(({ pluginName: _name, pluginDescription: _description, ...entry }) => entry);
    const descriptors = resolveRegisteredToolCapabilityCatalog(registry, true).descriptors;
    const groups = projectCapabilityCatalogGroups(descriptors);
    const compact = projectCapabilityBriefAtHeadroom({ entries, groups, headroom: 100_000 });
    expect(compact.message?.content).toContain("system: system [system_command, system_targets]");
    const bare = projectCapabilityBriefAtHeadroom({ entries: legacy, groups, headroom: 100_000 });
    expect(bare.message?.content.split("\n").at(-1)).toBe("Tool groups: system: system_command, system_targets");
    for (const entry of entries) {
      expect(compact.message?.content).not.toContain(entry.operationId);
      expect(bare.message?.content).not.toContain(entry.operationId);
    }
    for (const level of ["detailed", "titles", "groups"] as const) {
      expect(buildToolAvailabilityOverview(entries, groups, level))
        .toBe(buildToolAvailabilityOverview(legacy, groups, level));
    }
    expect(buildToolAvailabilityBrief(entries)).toEqual(buildToolAvailabilityBrief(legacy));
  });

  it("validates plugin descriptions without requiring metadata for standalone tools", () => {
    const definition = { name: "plain", routingCapability: "semantic_lookup", params: {} };
    expect(parseToolDefinition(definition)).not.toHaveProperty("pluginDescription");
    expect(parseToolDefinition({ ...definition, pluginDescription: "" }).pluginDescription).toBe("");
    expect(() => parseToolDefinition({ ...definition, pluginDescription: 42 }))
      .toThrow("Invalid tool definition for plain (pluginDescription)");
  });
});
