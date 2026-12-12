import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import type { WorkerCapabilityAdapter } from "../orchestration/worker-capabilities/index.js";
import type { RequestCapabilityExecutionView, RequestWorkerCapabilities } from "../request/execution-scope.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());
const lookup: CapabilityDescriptor = {
  capabilityId: "web.lookup",
  summary: "Find exact URLs.",
  effect: "observation",
  catalogGroups: ["web"],
  controls: {
    type: "object",
    additionalProperties: false,
    properties: {},
    required: [],
  },
};
const fetch: CapabilityDescriptor = {
  capabilityId: "web.fetch",
  summary: "Fetch selected URL.",
  effect: "observation",
  catalogGroups: ["web"],
  controls: {
    type: "object",
    additionalProperties: false,
    properties: { url: { type: "string", minLength: 1 } },
    required: ["url"],
  },
};
const urls = [
  "https://example.test/exact/a?revision=1&encoded=%2F",
  "https://example.test/exact/b#section",
];
const reply = (decision: unknown) => ({
  text: JSON.stringify({ decision }),
  meta: {},
});

test("C5/C8/C20: EA selects guided exact URLs before direct batch dispatch", async () => {
  const observed: string[] = [];
  const sharedGuidance = "EA_BATCH_GUIDANCE_SENTINEL";
  const lookupExecute = vi.fn(async () => ({
    outcome: "succeeded" as const,
    observedEffect: "observation" as const,
    summary: "Located both exact URLs.",
    referenceData: JSON.stringify({ first: urls[0], second: urls[1] }),
  }));
  const fetchExecute = vi.fn<
    WorkerCapabilityAdapter<RequestCapabilityExecutionView>["execute"]
  >(async (input) => {
    expect(input).not.toHaveProperty("controlsEvidenceExecutionIds");
    expect(input.controls).not.toHaveProperty("controlsEvidenceExecutionIds");
    observed.push(input.controls.url as string);
    return {
      outcome: "succeeded",
      observedEffect: "observation",
      summary: `Fetched ${input.controls.url}.`,
    };
  });
  const fixture = await createControlsEvidenceFixture({
    prompt:
      "Look up the two URLs, fetch the first then the second, and report.",
    workerCapabilityProvider: {
      getExecutionGuidance: async (capabilityId) =>
        capabilityId === fetch.capabilityId ? sharedGuidance : "",
      getDescriptors: () => [lookup, fetch],
      getAdapters: () => [
        { descriptor: lookup, execute: lookupExecute },
        { descriptor: fetch, execute: fetchExecute },
      ],
    },
  });
  let decisionCount = 0;
  fixture.invoke.mockImplementation(async (input) => {
    const messages = input.messages as readonly ChatMessage[];
    if (input.modelStep === "execution.response")
      return { text: "Fetched both selected URLs.", meta: {} };
    expect(input.modelStep).toBe("execution.decision");
    decisionCount++;
    if (decisionCount === 1)
      return reply({
        action: "search_tools",
        query: "web",
      });
    if (decisionCount === 2)
      return reply({
        action: "invoke_capability",
        capabilityId: lookup.capabilityId, keepToolIds: [fetch.capabilityId],
        workingDirectory: null,
      });
    if (decisionCount === 3) {
      const decisionContext = messages.map(({ content }) => content).join("\n");
      expect(decisionContext.split(sharedGuidance)).toHaveLength(2);
      const resultMessages = messages.filter(({ role }) => role === "tool");
      expect(resultMessages).toHaveLength(1);
      const result = JSON.parse(resultMessages[0]!.content);
      expect(result.kind).toBe("runtime_execution_capability_result_v1");
      const exact = JSON.parse(
        result.result.adapterResult.payload.referenceData,
      );
      expect(exact).toEqual({ first: urls[0], second: urls[1] });
      return reply({
        action: "invoke_capabilities",
        invocations: ["first", "second"].map((ordinal) => ({
          capabilityId: fetch.capabilityId,
          selectionControls: { url: exact[ordinal] },
        })),
      });
    }
    return reply({ action: "respond" });
  });
  await expect(runRequestRunner(fixture.request)).resolves.toMatchObject({
    output: "Fetched both selected URLs.",
  });
  expect(observed).toEqual(urls);
  expect(lookupExecute).toHaveBeenCalledOnce();
  expect(fetchExecute).toHaveBeenCalledTimes(2);
  expect(
    fixture.invoke.mock.calls.map(([input]) => input.modelStep),
  ).not.toContain("capability.controls");
});

test("C16: direct response adds no Controls selection schema, index or evidence", async () => {
  const fixture = await createControlsEvidenceFixture({
    workerCapabilityProvider: {
      getDescriptors: () => [],
      getAdapters: () => [],
    },
  });
  fixture.invoke.mockImplementation(async (input) => {
    expect(JSON.stringify(input.messages)).not.toContain(
      "controlsEvidenceExecutionIds",
    );
    expect(JSON.stringify(input.messages)).not.toContain(
      "eligibleControlsEvidenceExecutionIds",
    );
    expect(JSON.stringify(input.format ?? null)).not.toContain(
      "controlsEvidenceExecutionIds",
    );
    return input.modelStep === "execution.response"
      ? { text: "Four.", meta: {} }
      : reply({ action: "respond" });
  });
  await expect(runRequestRunner(fixture.request)).resolves.toMatchObject({
    output: "Four.",
  });
  expect(fixture.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual([
    "execution.decision",
    "execution.response",
  ]);
});

test("a first observation batch keeps both invoked tools and its selected follow-up", async () => {
  const descriptors = ["first", "second", "later", "unused"].map(name => ({
    ...lookup, capabilityId: `fixture_${name}`, summary: `Inspect fixture ${name}.`,
  }));
  const execute = vi.fn(async () => ({ outcome: "succeeded" as const, observedEffect: "observation" as const, summary: "Observed." }));
  const fixture = await createControlsEvidenceFixture({ workerCapabilityProvider: {
    getDescriptors: () => descriptors, getAdapters: () => descriptors.map(descriptor => ({ descriptor, execute })),
  } });
  let turns = 0;
  fixture.invoke.mockImplementation(async input => {
    if (input.modelStep === "execution.response") return { text: "Done.", meta: {} };
    expect(input.modelStep).toBe("execution.decision");
    if (++turns === 1) return reply({ action: "search_tools", query: "fixture" });
    if (turns === 2) return reply({ action: "invoke_capabilities", workingDirectory: ".",
      invocations: [{ capabilityId: "fixture_first" }, { capabilityId: "fixture_second" }],
      keepToolIds: ["fixture_later"] });
    const schema = JSON.stringify(input.format);
    for (const tool of ["fixture_first", "fixture_second", "fixture_later"]) expect(schema).toContain(tool);
    expect(schema).not.toContain("fixture_unused");
    expect(schema).not.toContain('"keepToolIds"');
    if (turns === 3) return reply({ action: "search_tools", query: "unmatched" });
    const messages = input.messages as readonly ChatMessage[];
    const offer = messages.find(message => message.content.includes('"kind":"runtime_tool_search_results_v1"'));
    if (turns === 4) {
      expect(JSON.parse(offer!.content)).toMatchObject({ latestSearch: { query: "unmatched", outcome: "no_matches" } });
      return reply({ action: "invoke_capability", capabilityId: "fixture_later" });
    }
    expect(JSON.parse(offer!.content)).not.toHaveProperty("latestSearch");
    return reply({ action: "respond" });
  });
  await expect(runRequestRunner(fixture.request)).resolves.toMatchObject({ output: "Done." });
  expect(turns).toBe(5);
  expect(execute).toHaveBeenCalledTimes(3);
});

test.each(["invoked", "kept"] as const)("retains an offered reference source when the consumer is %s without executing the source", async selection => {
  const ids = ["mark", "index", "inspect", "unrelated", "outside"];
  const descriptors = ids.map(capabilityId => ({
    ...lookup, capabilityId, summary: capabilityId === "outside" ? "Independent archive." : "Observe a fixture.",
  }));
  const executions: string[] = [];
  const provider: RequestWorkerCapabilities["provider"] = {
    getDescriptors: () => descriptors,
    getAdapters: () => descriptors.map(descriptor => ({ descriptor, execute: async () => {
      executions.push(descriptor.capabilityId);
      return { outcome: "succeeded", observedEffect: "observation", summary: "Observed." };
    } })),
    getAvailableTools: () => descriptors.map(({ capabilityId: operationId, summary }) => ({
      toolName: operationId, operationId, summary, catalogGroups: ["other"], effect: "read_only" as const,
      ...(operationId === "inspect" ? { referenceSourceOperationIds: ["index", "outside"] } : {}),
    })),
  };
  const fixture = await createControlsEvidenceFixture({ workerCapabilityProvider: provider });
  const invoked = selection === "invoked" ? "inspect" : "mark";
  let turns = 0;
  fixture.invoke.mockImplementation(async input => {
    if (input.modelStep === "execution.response") return { text: "Done.", meta: {} };
    expect(input.modelStep).toBe("execution.decision");
    if (++turns === 1) return reply({ action: "search_tools", query: "fixture" });
    const messages = input.messages as readonly ChatMessage[];
    const offer = messages.find(message => message.content.includes('"kind":"runtime_tool_search_results_v1"'));
    const matches = JSON.parse(offer!.content).matches.map((match: CapabilityDescriptor) => match.capabilityId);
    if (turns === 2) {
      expect(matches.sort()).toEqual(["index", "inspect", "mark", "unrelated"]);
      return reply({ action: "invoke_capability", workingDirectory: ".", capabilityId: invoked,
        keepToolIds: selection === "kept" ? ["inspect"] : [] });
    }
    expect(matches.sort()).toEqual(selection === "kept" ? ["index", "inspect", "mark"] : ["index", "inspect"]);
    return reply({ action: "respond" });
  });
  await expect(runRequestRunner(fixture.request)).resolves.toMatchObject({ output: "Done." });
  expect(executions).toEqual([invoked]);
});
