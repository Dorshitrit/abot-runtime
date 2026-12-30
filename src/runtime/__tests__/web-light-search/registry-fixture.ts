import { readFileSync } from "node:fs";
import { join } from "node:path";

import { onTestFinished, vi } from "vitest";

import { createWebPlugin } from "../../../../plugins/web/source/plugin.js";
import type { PublicHttpClient } from "../../../../plugins/web/source/public-http.js";
import { ABOT_RUNTIME_EXTENSION } from "../../../plugin-contract/manifest.js";
import { createConfiguredToolRegistry } from "../../capabilities/configured-tool-registry.js";
import { RequestToolState } from "../../capabilities/request-tool-state.js";
import { projectManifestRuntimeContract } from "../../plugins/manifest-projection.js";
import { parseAgentPluginManifest } from "../../plugins/manifest-validator.js";
import { fixtureContext } from "./search-fixture.js";

const pluginRoot = join(process.cwd(), "plugins/web");
const manifestPath = join(pluginRoot, "plugin.json");
const manifest = parseAgentPluginManifest(
  JSON.parse(readFileSync(manifestPath, "utf8")),
  "web",
);
const { capabilities } = projectManifestRuntimeContract(
  { pluginRoot, manifestPath, manifest },
  Object.keys(manifest.extensions[ABOT_RUNTIME_EXTENSION].capabilities),
);

export function registryFixture(
  options: { apiKey?: string; light?: unknown; missing?: string } = {},
) {
  const get = vi.fn<PublicHttpClient["get"]>(async () => {
    throw new Error("Control checks must finish before HTTP");
  });
  const plugin = createWebPlugin(
    {
      ...fixtureContext(options.light),
      secrets: { get: () => options.apiKey },
    },
    { httpClient: { get } },
  );
  const registry = createConfiguredToolRegistry(
    undefined,
    capabilities
      .filter(({ definition }) => definition.name !== options.missing)
      .map((capability) => ({
        ...capability,
        normalInvocation: {
          ...capability.normalInvocation,
          operations: capability.normalInvocation.operations.filter(
            (operation) => operation.operationId !== options.missing,
          ),
        },
        implementation: plugin.handlers[capability.definition.name]!,
        adapter: plugin.adapters?.[capability.definition.name],
        prepareRequest: plugin.prepareRequest,
      })),
  );
  const state = new RequestToolState();
  onTestFinished(() => state.dispose());
  const context = { requestId: "linked-controls", requestState: state.port };
  return {
    registry,
    get,
    context,
    prepare: () => registry.prepareRequest!(context),
  };
}
