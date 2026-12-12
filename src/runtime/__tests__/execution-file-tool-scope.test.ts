import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import { EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX, type ExecutionAgentDecisionContractOptions } from "../steps/execution-agent/contracts.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/parser.js";
import { routeFilePayloadAuthor } from "../request/execution-file-payload/author.js";
import { buildFilePayloadTools, parseFilePayloadToolSelection } from "../request/execution-file-payload/tools.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { filePayloadFixture, filePayloadInput } from "./support/execution-file-payload-fixture.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./support/request-execution-scope.js";

function capability(capabilityId: string, effect: CapabilityDescriptor["effect"],
  catalogGroups: CapabilityDescriptor["catalogGroups"] = ["read"]): CapabilityDescriptor {
  return {
    capabilityId, effect, catalogGroups, summary: `Synthetic operation ${capabilityId}.`,
    selectionControlIds: ["value"],
    controls: { type: "object", additionalProperties: false,
      properties: { value: { type: "string", minLength: 1 } }, required: ["value"] },
  };
}

const capabilities = [
  capability("alpha", "observation"), capability("beta", "mutation", ["write"]),
  capability("gamma", "mixed", ["write"]), capability("delta", "observation"),
];
const contract: ExecutionAgentDecisionContractOptions = {
  capabilities, allowRespond: false, maxBatchCapabilityExecutions: EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX,
};
const invocation = (capabilityId: string) => ({ capabilityId, selectionControls: { value: "input" } });
const selection = (capabilityId: string) => JSON.stringify({
  decision: { action: "invoke_capability", ...invocation(capabilityId) },
});
const batch = (...ids: string[]) => JSON.stringify({
  decision: { action: "invoke_capabilities", invocations: ids.map(invocation) },
});

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each([
  { loaded: undefined, offered: ["alpha", "delta"], rejected: ["beta", "gamma", "outside"] },
  { loaded: ["alpha", "beta", "gamma", "outside"], offered: ["alpha"], rejected: ["beta", "gamma", "outside", "delta"] },
  { loaded: [], offered: [], rejected: ["alpha", "beta", "gamma", "outside", "delta"] },
])("the scoped offer, schema, guidance and parser match the visible observations: $offered", async ({ loaded, offered, rejected }) => {
  const input = filePayloadInput();
  const guidance = vi.fn((id: string) => `Guidance for ${id}.`);
  const capabilityDiscovery = loaded ? { query: "fixture", capabilityIds: loaded } : undefined;
  const tools = await buildFilePayloadTools({
    getDescriptors: () => [...capabilities, capability("outside", "observation", ["web"])],
    getExecutionGuidance: guidance,
  }, { ...input, call: { ...input.call, capabilityDiscovery, workerCapabilityScope: { catalogGroupIds: ["read", "write"] } } });
  if (offered.length === 0) {
    expect(tools).toBeUndefined();
    expect(guidance).not.toHaveBeenCalled();
    return;
  }
  expect(tools).toBeDefined();
  const offer = JSON.parse(tools!.message.content);
  expect(offer.capabilities.map(({ capabilityId }: CapabilityDescriptor) => capabilityId)).toEqual(offered);
  expect(guidance.mock.calls.map(([id]) => id)).toEqual(offered);
  for (const id of rejected) {
    expect(JSON.stringify(offer.decisionFormat)).not.toContain(`"${id}"`);
    expect(() => parseFilePayloadToolSelection(selection(id), tools!.contract)).toThrow("payload_model_output_invalid");
  }
  expect(parseFilePayloadToolSelection(selection("alpha"), tools!.contract)).toMatchObject({ capabilityId: "alpha" });
});

test("a root's empty working set reaches its bound file author without leaking into a separately composed request", async () => {
  const f = await filePayloadFixture();
  const input = filePayloadInput();
  const scoped = { ...input, call: { ...input.call, workerCapabilityScope: { catalogGroupIds: ["read"] } } };
  function compose() {
    let author!: ReturnType<typeof routeFilePayloadAuthor>;
    const root = createTestRequestExecutionScopeWithCapabilities(f.request, (view) => {
      author = routeFilePayloadAuthor(view, { author: vi.fn() }, f.request.executionPolicy.authority,
        () => ({ getDescriptors: () => capabilities }));
      return f.request.workerCapabilities.provider;
    }, { executionPolicy: f.request.executionPolicy });
    return { root, author };
  }
  const first = compose();
  const fresh = compose();
  const emptyOffer = { ...scoped, call: { ...scoped.call, capabilityDiscovery: { query: "read", capabilityIds: [] } } };
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(JSON.stringify(messages)).not.toContain("execution_file_tools_v1");
    return { text: filePayloadOutput(messages, "Need the missing source.", "evidence"), meta: {} };
  });
  await expect(first.author.author(emptyOffer)).rejects.toMatchObject({ code: "payload_author_evidence_required" });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const offer = (messages as ChatMessage[]).find(({ content }) => content.includes('"kind":"execution_file_tools_v1"'));
    expect(JSON.parse(offer!.content).capabilities.map(({ capabilityId }: CapabilityDescriptor) => capabilityId)).toEqual(["alpha", "delta"]);
    return { text: "Exact file body\n", meta: {} };
  });
  await expect(fresh.author.author(scoped)).resolves.toEqual({ status: "authored", body: "Exact file body\n" });
});

test.each(["beta", "gamma", "unavailable"])("a full caller contract cannot admit %s into RAW handoff", (id) => {
  expect(() => parseFilePayloadToolSelection(selection(id), contract)).toThrow("payload_model_output_invalid");
});

test.each(["beta", "gamma"])("ordinary EA selection still admits declared %s effects", (id) => {
  expect(parseExecutionAgentDecisionOutput(selection(id), contract)).toMatchObject({
    ok: true, decision: { action: "invoke_capability", capabilityId: id },
  });
});

test("observation batches remain available and a forbidden member rejects the whole batch", () => {
  expect(parseFilePayloadToolSelection(batch("alpha", "delta"), contract)).toMatchObject({
    action: "invoke_capabilities", invocations: [{ capabilityId: "alpha" }, { capabilityId: "delta" }],
  });
  for (const id of ["beta", "gamma", "unavailable"]) {
    expect(() => parseFilePayloadToolSelection(batch("alpha", id), contract)).toThrow("payload_model_output_invalid");
  }
});

test("an observation needing payload authoring remains eligible by its declared effect", async () => {
  const descriptor = { ...capability("authored_observation", "observation"), requiresPayloadAuthoringObjective: true as const };
  const tools = await buildFilePayloadTools({ getDescriptors: () => [descriptor] }, filePayloadInput());
  expect(tools!.contract.capabilities).toEqual([descriptor]);
  expect(parseFilePayloadToolSelection(JSON.stringify({ decision: {
    action: "invoke_capability", ...invocation(descriptor.capabilityId), operationObjective: "Obtain the requested information.",
  } }), tools!.contract)).toMatchObject({ capabilityId: descriptor.capabilityId });
});

test.each(["unknown", undefined])("an invalid effect %j cannot enter the author tool scope", async (effect) => {
  const descriptor = { ...capability("invalid", "observation"), effect } as unknown as CapabilityDescriptor;
  await expect(buildFilePayloadTools({ getDescriptors: () => [descriptor] }, filePayloadInput()))
    .rejects.toThrow("descriptor_invalid");
  expect(() => parseFilePayloadToolSelection(selection("invalid"), { capabilities: [descriptor] }))
    .toThrow("payload_model_output_invalid");
});

test("a known mutation-only active group has no tool offer without invalidating its scope", async () => {
  const input = filePayloadInput();
  await expect(buildFilePayloadTools({ getDescriptors: () => capabilities }, {
    ...input, call: { ...input.call, workerCapabilityScope: { catalogGroupIds: ["write"] } },
  })).resolves.toBeUndefined();
});

test.each(["write", "abort"] as const)("without observation tools, RAW %s remains available", async (outcome) => {
  const f = await filePayloadFixture();
  const body = outcome === "write" ? "EXACT_OUTPUT\r\n" : "A prerequisite change needs the Execution Agent.";
  f.invoke.mockImplementation(async (input) => {
    expect((input.messages as readonly ChatMessage[]).some(({ content }) => content.includes('"kind":"execution_file_tools_v1"'))).toBe(false);
    return { text: filePayloadOutput(input.messages, body, outcome), meta: {} };
  });
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority,
    () => ({ getDescriptors: () => capabilities.filter(({ effect }) => effect !== "observation") }));
  const result = author.author(filePayloadInput());
  if (outcome === "abort") await expect(result).rejects.toMatchObject({ code: "payload_author_declined" });
  else await expect(result).resolves.toEqual({ status: "authored", body });
  expect(f.invoke).toHaveBeenCalledOnce();
});
