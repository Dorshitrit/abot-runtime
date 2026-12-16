import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolModuleDeclaration } from "../../capabilities/tool-types.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import * as configuredSandbox from "../command-sandbox/configured.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { runRequestRunner } from "../request/runner.js";
import { createRequestWorkerCapabilityProvider } from "../request/worker-capability-composition.js";
import { loadPublicRuntimeConfig } from "./public-runtime-config-fixture.js";
import { executionPrefixCachePolicy } from "./support/execution-prefix-cache-fixture.js";
import { capsules } from "./support/filesystem-scope-integration-fixture.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./support/request-execution-scope.js";
import { stableDecisionVariants, type DecisionSchemaNode } from "./support/stable-decision-fixture.js";
import { targetEaSeed } from "./support/system-target-ea-script.js";

const catalog = "runtime_tool_search_results_v1";
const shelf = "lookup_shelf";
const exhibit = "lookup_exhibit";
const wrapper = "run_code_mode";
const intermediate = "private intermediate detail";

function lookup(group: string, operationId: string, read: ToolModuleDeclaration["implementation"], directInvocationOnly = false): ToolModuleDeclaration {
  return {
    definition: { name: group + "_lookup", pluginName: group + "-fixture", catalogGroups: [group], routingCapability: "semantic_lookup" },
    normalInvocation: { version: 1, operations: [{ operationId, summary: "Read a fixture entry.",
      effect: "read_only", approval: "request_policy", directInvocationOnly,
      input: { type: "object", properties: { key: { type: "string", minLength: 1, maxLength: 100 } },
        required: [], additionalProperties: false } }] },
    implementation: read,
  };
}

const undiscoveredScript = 'a = call("lookup_exhibit", {})\nreturn a["data"]["title"]';
const chainedScript = 'a = call("lookup_shelf", {})\nb = call("lookup_exhibit", {"key": a["data"]["title"]})\nreturn b["data"]["title"]';

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => {
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

it.each(["legacy", "stable"])("defers the reference until entry and binds only selected reads on the %s wire", async wire => {
  const shelfLookup = vi.fn<ToolModuleDeclaration["implementation"]>(async () => ({
    ok: true, content: intermediate, data: { title: "Atlas", hidden: intermediate }, producedNewInformation: true,
  }));
  const exhibitLookup = vi.fn<ToolModuleDeclaration["implementation"]>(async params => ({
    ok: true, content: intermediate, data: { title: params.key + " exhibit" }, producedNewInformation: true,
  }));
  const archiveIds = Array.from({ length: 8 }, (_, index) => `browse_archive_${index}`);
  const browseArchive = vi.fn<ToolModuleDeclaration["implementation"]>();
  const registry = createConfiguredToolRegistry(undefined, [
    lookup("library", shelf, shelfLookup), lookup("museum", exhibit, exhibitLookup),
    ...archiveIds.map((id, index) => lookup(`archive_${index}`, id, browseArchive, true)),
  ]);
  type Packet = { script: string; operations: string[]; results: { data: { title: string } }[] };
  const packets: Packet[] = [];
  vi.spyOn(configuredSandbox, "createConfiguredCommandSandbox").mockReturnValue({
    async start(request) {
      const encoded = request.command.slice(request.command.lastIndexOf(" ") + 1);
      const packet = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Packet;
      packets.push(packet);
      const index = packet.results.length;
      // This transport can even propose a closed operation. The real host still owns admission.
      let frame: object;
      if (index === 0) {
        frame = { kind: "call", index, operation: packet.script === undiscoveredScript ? exhibit : shelf, controls: {} };
      } else if (index === 1 && packet.script === chainedScript) {
        frame = { kind: "call", index, operation: exhibit, controls: { key: packet.results[0].data.title } };
      } else {
        frame = { kind: "return", index, value: packet.results.at(-1)!.data.title };
      }
      return { stdout: Readable.from([JSON.stringify(frame)]), stderr: Readable.from([]),
        completion: Promise.resolve({ exitCode: 0 }), cancel() {} };
    },
  });
  const scriptDecision = (script: string) => ({ action: "invoke_capability", capabilityId: wrapper,
    selectionControls: { script } });
  const fullSearch = { action: "search_tools", query: "library shelf museum exhibit archive" };
  const direct = [shelf, exhibit, ...archiveIds];
  const eligible = [shelf, exhibit];
  const choose = (operationIds: string[]) => ({ action: "enter_code_mode", operationIds });
  type Step = { choice: object; direct?: string[]; entry?: string[]; reference?: string[]; receipt?: string };
  const decisions: Step[] = [
    { choice: fullSearch },
    { choice: choose([shelf]), direct, entry: eligible },
    { choice: { ...scriptDecision(undiscoveredScript), workingDirectory: "." }, reference: [shelf] },
    { choice: fullSearch, receipt: "code_mode_guest_invalid_call" },
    { choice: choose(eligible), direct, entry: eligible },
    { choice: scriptDecision(chainedScript), reference: eligible },
    { choice: fullSearch, receipt: "Atlas exhibit" },
    { choice: choose([shelf]), direct, entry: eligible },
    { choice: { action: "search_tools", query: archiveIds[0] }, reference: [shelf] },
    { choice: { action: "respond" }, direct, entry: eligible },
  ];
  let decision = 0;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    const visible = JSON.stringify(input.messages);
    expect(visible).not.toContain(intermediate);
    if (input.modelStep === "execution.response") return { text: "Atlas exhibit", meta: {} };
    expect(input.modelStep).toBe("execution.decision");
    const step = decisions[decision++]!;
    expect(step).toBeDefined();
    const active = capsules(input, catalog).at(-1);
    const references = capsules(input, "runtime_code_mode_reference_v1");
    const variants = stableDecisionVariants((input.format as { schema: DecisionSchemaNode }).schema);
    const action = (name: string) => variants.filter(variant => variant.properties?.action?.enum?.includes(name));
    const invocable = [...new Set(action("invoke_capability").flatMap(variant => variant.properties?.capabilityId?.enum ?? []))].sort();
    if (step.reference) {
      expect(references).toHaveLength(1);
      const ref = references[0]!;
      expect(ref.scriptSyntax).toContain("call(");
      expect(ref.result).toContain("{content, data}");
      const operations = ref.operations as { operationId: string; input: unknown }[];
      expect(operations.map(op => op.operationId).sort()).toEqual([...step.reference].sort());
      for (const operation of operations) {
        expect(operation.input).toMatchObject({ properties: { key: { type: "string" } } });
        expect(operation).not.toHaveProperty("resultDataSchema");
      }
      expect(invocable).toEqual([wrapper]);
      expect(action("respond").length).toBeGreaterThan(0);
      expect(action("search_tools").length).toBeGreaterThan(0);
      expect(action("enter_code_mode")).toHaveLength(0);
      const batches = action("invoke_capabilities");
      expect(batches).toHaveLength(1);
      const item = batches[0]!.properties!.invocations!.items!;
      expect((item.anyOf ?? [item]).flatMap(n => n.properties?.capabilityId?.enum ?? [])).toEqual([wrapper]);
      if (decision === 3) {
        expect(packets).toHaveLength(0);
        expect(shelfLookup).not.toHaveBeenCalled();
        expect(exhibitLookup).not.toHaveBeenCalled();
      }
    } else {
      expect(references).toHaveLength(0);
      expect(visible).not.toContain("exact.operation-id");
      expect(JSON.stringify(input.format)).not.toContain("exact.operation-id");
      expect(JSON.stringify(variants)).not.toContain('"' + wrapper + '"');
      if (step.direct) {
        const rows = (active?.matches ?? []) as { capabilityId: string }[];
        expect(rows.map(row => row.capabilityId).sort()).toEqual([...step.direct].sort());
        expect(invocable).toEqual([...step.direct].sort());
      }
      if (step.entry) {
        expect(active?.codeMode).toMatchObject({ action: "enter_code_mode" });
        const choices = action("enter_code_mode");
        expect(choices).toHaveLength(1);
        expect(choices[0]!.properties?.operationIds?.items?.enum?.slice().sort()).toEqual([...step.entry].sort());
      } else if (!step.receipt) {
        expect(active?.codeMode).toBeUndefined();
        expect(action("enter_code_mode")).toHaveLength(0);
      }
    }
    if (step.receipt) expect(visible).toContain(step.receipt);
    return { text: JSON.stringify({ decision: step.choice }), meta: {} };
  });
  const config = { ...loadPublicRuntimeConfig([]), toolSandboxEnabled: true };
  const policy = resolveRequestExecutionPolicy("execution-agent-v1");
  const seed = targetEaSeed(invoke, "full_access");
  const scope = createTestRequestExecutionScopeWithCapabilities({ ...seed,
    ...(wire === "stable" ? { modelPolicy: executionPrefixCachePolicy } : {}), prompt: "Find the exhibit for a library shelf." },
    request => createRequestWorkerCapabilityProvider({ request, executionPolicyAuthority: policy.authority,
      runtimeConfig: config, toolRegistryOverride: registry, modelPlugins: { codeMode: true } }), { executionPolicy: policy });
  const result = await runRequestRunner(scope);
  expect(result.output).toBe("Atlas exhibit");
  expect(decision).toBe(decisions.length);
  expect(shelfLookup).toHaveBeenCalledTimes(1);
  expect(exhibitLookup).toHaveBeenCalledTimes(1);
  expect(exhibitLookup.mock.calls[0][0]).toEqual({ key: "Atlas" });
  expect(browseArchive).not.toHaveBeenCalled();
  expect(packets.map(packet => [...packet.operations].sort())).toEqual([
    [shelf], [exhibit, shelf], [exhibit, shelf], [exhibit, shelf],
  ]);
  expect(result.finalObservation?.observationContent).not.toContain(intermediate);
});
