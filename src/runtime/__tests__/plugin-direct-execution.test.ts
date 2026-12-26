import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolImplementation } from "../../capabilities/tool-types.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { runRequestRunner } from "../request/runner.js";
import { createRequestWorkerCapabilityProvider } from "../request/worker-capability-composition.js";
import { loadPublicRuntimeConfig } from "./public-runtime-config-fixture.js";
import { executionPrefixCachePolicy } from "./support/execution-prefix-cache-fixture.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./support/request-execution-scope.js";
import { targetEaSeed } from "./support/system-target-ea-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

it.each(["legacy", "stable"])("an old Code Mode opt-in grants only direct plugin calls on the %s wire", async wire => {
  const read = vi.fn<ToolImplementation>(async () => ({
    ok: true, content: "Atlas", producedNewInformation: true,
  }));
  const registry = createConfiguredToolRegistry(undefined, [{
    definition: { name: "library_lookup", pluginName: "library-fixture", catalogGroups: ["read"] },
    normalInvocation: { version: 1, operations: [{
      operationId: "lookup_shelf", summary: "Read a shelf.", approval: "request_policy",
      input: { type: "object", properties: {}, required: [], additionalProperties: false },
    }] },
    implementation: read,
  }]);
  const decisions = [
    { action: "search_tools", query: "lookup_shelf" },
    { action: "invoke_capability", capabilityId: "lookup_shelf", workingDirectory: "." },
    { action: "respond" },
  ];
  let index = 0;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    expect(JSON.stringify([input.messages, input.format])).not.toMatch(/code_mode|codeMode/u);
    if (input.modelStep === "execution.response") return { text: "Atlas", meta: {} };
    expect(input.modelStep).toBe("execution.decision");
    if (index === 1) expect(JSON.stringify(input.format)).toContain("lookup_shelf");
    if (index === 2) expect(JSON.stringify(input.messages)).toContain("Atlas");
    return { text: JSON.stringify({ decision: decisions[index++] }), meta: {} };
  });
  const runtimeConfig = { ...loadPublicRuntimeConfig([]), toolSandboxEnabled: true };
  const policy = resolveRequestExecutionPolicy("execution-agent-v1");
  const scope = createTestRequestExecutionScopeWithCapabilities({
    ...targetEaSeed(invoke, "full_access"),
    ...(wire === "stable" ? { modelPolicy: executionPrefixCachePolicy } : {}),
    prompt: "Read the library shelf.",
  }, request => createRequestWorkerCapabilityProvider({
    request, executionPolicyAuthority: policy.authority, runtimeConfig,
    toolRegistryOverride: registry, modelPlugins: { codeMode: true },
  }), { executionPolicy: policy });
  const provider = scope.workerCapabilities.provider;
  expect(provider.getDescriptors().map(tool => tool.capabilityId)).toEqual(["lookup_shelf"]);
  expect(provider.getAdapters().map(adapter => adapter.descriptor.capabilityId)).toEqual(["lookup_shelf"]);
  expect((await runRequestRunner(scope)).output).toBe("Atlas");
  expect(index).toBe(decisions.length);
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][1]?.executionAuthority).not.toHaveProperty("admittedOperationIds");
});
