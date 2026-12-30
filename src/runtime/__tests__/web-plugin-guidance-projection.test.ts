import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import sourceEntrypoint from "../../../plugins/web/source/index.js";
import type { RuntimePluginEntrypointFactory } from "../../plugin-contract/entrypoint.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { RequestToolState } from "../capabilities/request-tool-state.js";
import { loadBundledPluginEntrypoint } from "./public-plugin-test-support.js";
import { fixtureContext } from "./web-light-search/search-fixture.js";
import { projectNormalInvocationDefinition } from "../../capabilities/normal-invocation/definition-projection.js";
import type { RegisteredToolNormalInvocation } from "../../capabilities/tool-types.js";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";
import { createRegisteredToolWorkerCapabilityProvider } from "../adapters/registered-tool-worker-capabilities.js";
import { projectAvailableTools } from "../capabilities/tool-availability.js";
import { buildPluginDiscoveryCatalogText } from "../context/capability-descriptions.js";
import { createSkillsContextProvider } from "../context/skills-context.js";
import { projectManifestRuntimeContract } from "../plugins/manifest-projection.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import type { ToolRegistry } from "../ports.js";
import { projectWorkerCapabilitySelectionCatalog } from "../steps/worker-decision/capability-catalog.js";

const pluginRoot = join(process.cwd(), "plugins/web");
const manifestPath = join(pluginRoot, "plugin.json");
const manifest = parseAgentPluginManifest(
  JSON.parse(readFileSync(manifestPath, "utf8")),
  "web",
);
const capabilities = manifest.extensions[ABOT_RUNTIME_EXTENSION].capabilities;

function project(capabilityIds = Object.keys(capabilities)) {
  return projectManifestRuntimeContract(
    { pluginRoot, manifestPath, manifest },
    capabilityIds,
  );
}

function registrations(): RegisteredToolNormalInvocation[] {
  return project().capabilities.map(({ definition, normalInvocation }) => ({
    toolName: definition.name,
    definition: {
      ...definition,
      ...projectNormalInvocationDefinition({
        toolName: definition.name,
        contract: normalInvocation,
      }),
    },
    contract: normalInvocation,
  }));
}

function workerProvider() {
  const projection = project();
  const skills = createSkillsContextProvider({
    skills: projection.skills,
    actionSkills: projection.capabilitySkills,
  });
  return createRegisteredToolWorkerCapabilityProvider({
    getRequestToolRegistry: () =>
      ({
        listNormalInvocations: registrations,
      }) as unknown as ToolRegistry,
    requestId: "web-guidance-projection",
    sessionId: "web-guidance-session",
    abortSignal: new AbortController().signal,
    toolPermissionMode: "full_access",
    nextApprovalId: () => "unused",
    loadActionSkillContext: skills.getActionContext,
  });
}

describe("Web plugin guidance projection", () => {
  test("preserves the complete plugin description in compact discovery", () => {
    expect(manifest.description).toBeTruthy();
    expect(Array.from(manifest.description!).length).toBeLessThanOrEqual(160);
    const catalog = buildPluginDiscoveryCatalogText(
      ["web"],
      projectAvailableTools(registrations()),
    );
    expect(catalog).toContain(manifest.description);
    expect(catalog).not.toContain(capabilities.web_fetch!.description);
    expect(catalog).not.toContain("fetch_one");
  });

  test.each(["source", "bundle"])(
    "limits Studio and standalone discovery to independent operations (%s)",
    async (kind) => {
      const create =
        kind === "source"
          ? sourceEntrypoint
          : loadBundledPluginEntrypoint<
              Parameters<RuntimePluginEntrypointFactory>[0],
              ReturnType<RuntimePluginEntrypointFactory>
            >("web");
      const entry = create({ ...fixtureContext(undefined), pluginRoot });
      const modules = project().capabilities.map((capability) => ({
        ...capability,
        implementation: entry.handlers[capability.definition.name]!,
        adapter: entry.adapters?.[capability.definition.name],
        prepareRequest: entry.prepareRequest,
      }));
      const registry = createConfiguredToolRegistry(undefined, modules);
      const standalone = ["web_fetch", "web_search"];
      const names = (tools: ToolRegistry) =>
        tools
          .listDefinitions()
          .map(({ name }) => name)
          .sort();
      expect(
        (await registry.discoverOperations!())
          .map(({ toolName }) => toolName)
          .sort(),
      ).toEqual(standalone);
      expect(names(await registry.prepareRequest!())).toEqual(standalone);
      expect(
        names(await registry.prepareRequest!({ requestId: "unbound" })),
      ).toEqual(standalone);
      const state = new RequestToolState();
      try {
        const context = {
          requestId: "agent-request",
          requestState: state.port,
        };
        expect(names(await registry.prepareRequest!(context))).toEqual(
          Object.keys(capabilities).sort(),
        );
        const restricted = createConfiguredToolRegistry(
          undefined,
          modules.filter((m) => m.definition.name !== "web_open"),
        );
        const denied = createConfiguredToolRegistry(
          undefined,
          modules.filter((m) => m.definition.name !== "web_fetch"),
        );
        expect(names(await denied.prepareRequest!(context))).toEqual([
          "web_search",
        ]);
        expect(names(await restricted.prepareRequest!(context))).toEqual(
          standalone,
        );
      } finally {
        await state.dispose();
      }
    },
  );

  test("offers every operation summary for selection without controls or skills", () => {
    const descriptors = workerProvider().getDescriptors();
    const selection = JSON.stringify(
      projectWorkerCapabilitySelectionCatalog(descriptors).promptPayload,
    );
    expect(descriptors).toHaveLength(10);
    for (const capability of Object.values(capabilities)) {
      for (const [id, declared] of Object.entries(capability.operations)) {
        const descriptor = descriptors.find(
          (entry) => entry.capabilityId === id,
        )!;
        expect(descriptor.summary).toBe(declared.summary);
        expect(selection).toContain(JSON.stringify(declared.summary));
        expect(descriptor.catalogGroups).toEqual(["web"]);
        expect(descriptor).not.toHaveProperty("effect");
        expect(declared.approval).toBe("request_policy");
        expect(descriptor.controls).toEqual(declared.input);
      }
      for (const skill of capability.skills)
        expect(selection).not.toContain(skill);
    }
    expect(selection).not.toContain('"controls"');
  });

  test("preserves legacy search and fetch inputs and bounds the new controls", () => {
    const descriptors = workerProvider().getDescriptors();
    const query = { type: "string", minLength: 1, maxLength: 400 };
    const url = { type: "string", minLength: 1, maxLength: 4096 };
    const source = { type: "string", minLength: 1, maxLength: 64 };
    const line = { type: "integer", minimum: 1, maximum: 150000 };
    const date = { type: "string", minLength: 10, maxLength: 10 };
    const list = (items: object, maxItems: number) => ({
      type: "array",
      minItems: 1,
      maxItems,
      items,
    });
    const domains = list({ type: "string", minLength: 3, maxLength: 253 }, 5);
    for (const [id, required, properties] of [
      ["search_one", ["query"], { query }],
      ["search_many", ["queries"], { queries: list(query, 5) }],
      [
        "search_linked",
        ["topic", "startUrls"],
        { topic: query, startUrls: list({ ...url, maxLength: 500 }, 3) },
      ],
      ["fetch_one", ["url"], { url }],
      ["fetch_many", ["urls"], { urls: list(url, 3) }],
      [
        "search_filtered",
        ["terms"],
        {
          terms: list(query, 5),
          language: { type: "string", minLength: 2, maxLength: 8 },
          country: { type: "string", minLength: 2, maxLength: 3 },
          from: date,
          to: date,
          includeDomains: domains,
          excludeDomains: domains,
          page: { type: "integer", minimum: 0, maximum: 9 },
        },
      ],
      ["open_web_page", ["target"], { target: url }],
      ["open_web_pages", ["targets"], { targets: list(url, 3) }],
      [
        "find_in_web_page",
        ["sources", "text"],
        {
          sources: list(source, 3),
          text: { type: "string", minLength: 1, maxLength: 256 },
          start: line,
        },
      ],
      [
        "read_web_page",
        ["source"],
        {
          source,
          start: line,
          end: line,
          linkStart: { type: "integer", minimum: 1, maximum: 128 },
        },
      ],
    ] as const) {
      expect(
        descriptors.find((entry) => entry.capabilityId === id)?.controls,
        id,
      ).toEqual({
        type: "object",
        additionalProperties: false,
        properties,
        required,
      });
    }
  });

  test.each(Object.keys(capabilities))(
    "loads only the selected skill for %s and its operations",
    async (tool) => {
      const selected = project([tool]);
      const name = tool + "_skill";
      const expected = readFileSync(
        join(pluginRoot, "skills", name, "SKILL.md"),
        "utf8",
      ).trim();
      expect(selected.capabilities).toHaveLength(1);
      expect(selected.capabilities[0]!.definition.description).toBe(
        capabilities[tool]!.description,
      );
      expect(selected.capabilitySkills).toEqual({ [tool]: [name] });
      expect(Object.keys(selected.skills)).toEqual([name]);
      expect(selected.skills[name]?.trim()).toBe(expected);
      const provider = workerProvider();
      for (const { capabilityId } of provider.getDescriptors()) {
        const guidance = await provider.getExecutionGuidance!(capabilityId);
        if (Object.hasOwn(capabilities[tool]!.operations, capabilityId)) {
          expect(guidance).toContain(expected);
        } else {
          expect(guidance).not.toContain(expected);
        }
      }
    },
  );
});
