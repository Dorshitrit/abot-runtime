import { expectLegacyAndFullPlusInventories } from "./full-plus-inventory-fixture.js";
import { describe, expect, test, vi } from "vitest";

import { createDefaultToolRegistry } from "../default-environment-adapters.js";
import { loadPublicRuntimeConfig } from "./public-runtime-config-fixture.js";
import { loadBundledPluginEntrypoint } from "./public-plugin-test-support.js";

describe("system-probe plugin parity", () => {
  test("exposes the baseline system_probe contract from one plugin declaration", () => {
    const config = loadPublicRuntimeConfig(["system-probe"]);
    const registry = expectLegacyAndFullPlusInventories(
      createDefaultToolRegistry({
        ...config,
        plugins: { enabled: true, allow: ["system-probe"] },
      }),
    );

    expect(registry.listDefinitions().map(({ name }) => name)).toEqual([
      "abot_skills",
      "system_probe",
    ]);
    const definition = registry.getDefinition("system_probe");
    expect(definition).not.toHaveProperty("routingCapability");
    expect(definition).not.toHaveProperty("developmentRoles");
    expect(definition).not.toHaveProperty("controlsRefinement");
    expect(definition).toMatchObject({
      catalogGroups: ["read", "system"],
      eventPresentation: {
        metadata: {
          path: { param: "path", kind: "string" },
        },
        resultMetadata: {
          path: { path: "data.diskPath", kind: "preview" },
        },
      },
    });
    expect(Object.keys(registry.getImplementations())).toEqual([
      "abot_skills",
      "system_probe",
    ]);

    const registrations = registry.listNormalInvocations?.() ?? [];
    expect(registrations.map(({ toolName }) => toolName))
      .toEqual(["abot_skills", "system_probe"]);
    expect(registrations.find(({ toolName }) => toolName === "system_probe")?.contract).toEqual({
      version: 1,
      operations: [
        {
          operationId: "inspect_system_state",
          summary: expect.any(String),
          input: {
            type: "object",
            additionalProperties: false,
            properties: {},
            required: [],
          },
          approval: "request_policy",
        },
        {
          operationId: "inspect_disk_state_for_path",
          summary: expect.any(String),
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              path: {
                type: "string",
                minLength: 1,
                maxLength: 4_096,
              },
            },
            required: ["path"],
          },
          approval: "request_policy",
        },
      ],
    });
  });

  test.skipIf(process.platform === "win32")(
    "delegates the default root-filesystem probe to the runtime path authority",
    async () => {
      const resolve = vi.fn(() => ({
        location: "host_system",
        rootPath: "/",
        absolutePath: "/",
        relativePath: "",
        logicalPath: "/",
      }));
      const createPlugin = loadBundledPluginEntrypoint<
        Readonly<Record<string, unknown>>,
        Readonly<{
          handlers: Readonly<{
            system_probe: (
              params: Record<string, unknown>,
            ) => Promise<Record<string, unknown>>;
          }>;
        }>
      >("system-probe");
      const handler = createPlugin({
        runtimePathResolver: { resolve },
        runtimePaths: { rootDir: "/runtime" },
      }).handlers.system_probe;

      const result = await handler({});
      expect(result).toMatchObject({
        ok: true,
        content: expect.stringContaining("disk_path: /"),
        data: {
          diskPath: "/",
          diskStatus: "available",
        },
      });
      expect(result.content).not.toContain("hostname:");
      expect(result.content).not.toContain("resolved_disk_path:");
      expect(resolve).toHaveBeenCalledWith("/", {
        requirePath: true,
        allowedLocations: ["agent_work", "workspace", "host_system"],
      });
    },
  );
});
