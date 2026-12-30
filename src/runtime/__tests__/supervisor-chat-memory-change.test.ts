import { afterEach, beforeEach, expect, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { markInvocationContextMessage } from "../../model-gateway/protocol/invocation-context.js";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import type { LongTermMemoryRecord, LongTermMemoryService } from "../long-term-memory/contracts.js";
import { prepareConversationMemoryAuthoring } from "../long-term-memory/conversation-authoring/context.js";
import { projectLongTermMemoryMessage } from "../long-term-memory/projection.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { createSupervisorEntryMemoryFormat, parseSupervisorEntryMemoryOutput } from "../steps/supervisor-decision/entry-memory-contract.js";
import { createSupervisorDecisionFormat } from "../steps/supervisor-decision/format.js";
import { createFusedSupervisorEntryFormat } from "../steps/supervisor-decision/fused-contracts.js";
import { createSupervisorMemoryRoutingFormat, parseSupervisorMemoryRoutingOutput } from "../steps/supervisor-decision/memory-fusion.js";
import { preserveSupervisorMemoryRoutingContext } from "../steps/supervisor-decision/memory-compaction.js";
import { parseSupervisorDecisionOutput } from "../steps/supervisor-decision/parser.js";
import { createSupervisorMemoryCandidatesFormat } from "../steps/supervisor-response/memory-authoring.js";
import { MEMORY_RECORD, modelMessages } from "./support/memory-recall-runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import {
  createSupervisorMemoryFusionFixture, MEMORY_PROPOSAL, memoryFusionCapsules, memoryFusionFormat, RAW_ANSWER,
} from "./support/supervisor-memory-fusion-fixture.js";

const saved: LongTermMemoryRecord = {
  ...MEMORY_RECORD, provenance: { kind: "manual", source: "management_api" },
  automaticManagement: "protected", conversationWrite: { sessionId: "original", requestId: "save", action: "created" },
};
const prompt = "Please delete my saved preference for two short paragraphs.";
const change = { action: "delete", target: "k1", requestQuote: prompt, content: null };
const presentation = { includeAcknowledgement: false, includeTitle: false };
const phases = {
  entry: "supervisor_fused_entry_with_memory_candidates",
  routing: "supervisor_decision_with_memory_candidates",
  separate: "supervisor_memory_candidates",
};

const services: LongTermMemoryService[] = [];
beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  for (const memory of services.splice(0)) await memory.retention?.stop();
  resetDebugLoggerConfig();
});

async function fixture(phase: keyof typeof phases, toolPermissionMode: "full_plus" | "full_access" = "full_plus") {
  const repository = createInMemoryLongTermMemoryRepository();
  await repository.update(() => ({
    records: [saved], vectors: [{ memoryId: saved.id, modelFingerprint: "fixture", dimensions: 2, vector: [1, 0] }],
  }));
  const memory = createLongTermMemoryService({
    repository, enabled: true, emitClientEvents: false,
    embeddings: { embed: async ({ texts }) => ({ modelFingerprint: "fixture", dimensions: 2, vectors: texts.map(() => [1, 0]) }) },
  });
  services.push(memory);
  const f = createSupervisorMemoryFusionFixture({ greeting: phase !== "routing", candidates: [] });
  const modelPolicy = f.request.modelPolicy!;
  const separatePolicy = { ...modelPolicy, profiles: { test: { ...modelPolicy.profiles!.test!,
    calibration: { "supervisor.response": { generation: { temperature: 0.9 } } },
  } } };
  const request = deriveTestRequestExecutionScope(f.request, {
    prompt, toolPermissionMode, longTermMemory: memory, modelPolicy: phase === "separate" ? separatePolicy : modelPolicy,
  });
  return { ...f, request, repository };
}

test.each(["entry", "routing", "separate"] as const)("SUPER carries an accepted %s change through a single RAW call", async phase => {
  const f = await fixture(phase);
  const original = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async input => {
    const reply = await original(input);
    if (memoryFusionFormat(input) !== phases[phase]) return reply;
    const output = JSON.parse(reply.text);
    const authoring = output.decision ?? output;
    authoring.memoryChange = change;
    return { ...reply, text: JSON.stringify(output) };
  });
  const result = await runRequestRunner(f.request);
  expect(result.output).toBe(RAW_ANSWER);
  expect(result.memoryCandidates).toHaveLength(0);
  expect(result.memoryCandidates).toHaveProperty("memoryChange", expect.objectContaining({
    action: "delete", id: saved.id, expectedUpdatedAt: saved.updatedAt, previousContent: saved.content,
    sessionId: f.request.sessionId, requestId: f.request.requestId, toolPermissionMode: "full_plus",
  }));
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls).toHaveLength({ entry: 2, routing: 7, separate: 3 }[phase]);
  const authoring = calls.at(-2)!;
  if (phase === "routing") {
    const initial = calls.at(-3)!;
    expect(memoryFusionFormat(initial)).toBe(phases.routing);
    expect(initial.format).toEqual(authoring.format);
    expect(memoryFusionCapsules(initial, "conversation_memory_authoring_reference_v1"))
      .toEqual(memoryFusionCapsules(authoring, "conversation_memory_authoring_reference_v1"));
    expect(modelMessages(initial).filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
  }
  expect(memoryFusionFormat(authoring)).toBe(phases[phase]);
  expect(modelMessages(authoring).filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
  expect(memoryFusionCapsules(authoring, "conversation_memory_authoring_reference_v1")).toHaveLength(1);
  expect(JSON.stringify(authoring.format)).toContain('"memoryChange"');
  for (const input of [...calls.filter(call => call.modelStep?.startsWith("worker.")), calls.at(-1)!]) {
    expect(memoryFusionCapsules(input, "conversation_memory_authoring_reference_v1")).toEqual([]);
    expect(JSON.stringify(input.format ?? {})).not.toContain('"memoryChange"');
  }
  const raw = modelMessages(calls.at(-1)!);
  expect(JSON.stringify(raw)).not.toContain(saved.id);
  const suggestion = "runtime_supervisor_response_recommendation_v1";
  expect(memoryFusionCapsules(authoring, suggestion)).toEqual([]);
  const recommendations = memoryFusionCapsules(calls.at(-1)!, suggestion);
  expect(recommendations).toHaveLength(phase === "routing" ? 0 : 1);
  const neutral = await fixture(phase);
  await runRequestRunner(neutral.request);
  const ordinary = modelMessages(neutral.invoke.mock.calls.at(-1)![0]);
  expect(recommendations).toEqual(memoryFusionCapsules(neutral.invoke.mock.calls.at(-1)![0], suggestion));
  expect(raw[0]?.content).not.toBe(ordinary[0]?.content);
  expect((await f.repository.read()).records).toEqual([saved]);
});

test.each(["entry", "routing"] as const)("a deferred %s assessment cannot authorize a change from stale refs", async phase => {
  const f = await fixture(phase);
  let deferred = false;
  const request = deriveTestRequestExecutionScope(f.request, {
    modelGatewayClient: {
      ...f.request.modelGatewayClient,
      async countInputTokens(input) {
        const invocation = resolveModelInvocation(input);
        const oversized = memoryFusionFormat(input) === phases[phase];
        if (oversized && !deferred) {
          deferred = true;
          await f.repository.update(() => ({ records: [], vectors: [] }));
        }
        return { inputTokens: oversized ? 31_000 : 1_000, profileId: invocation.profile.id,
          provider: invocation.profile.provider, model: invocation.model,
          contextWindowTokens: invocation.profile.contextWindowTokens, source: "provider_input_token_count" };
      },
    },
  });
  const original = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async input => memoryFusionFormat(input) === phases.separate
    ? { text: JSON.stringify({ memoryCandidates: [], memoryChange: change }), meta: {} } : original(input));
  const result = await runRequestRunner(request);
  expect(deferred).toBe(true);
  expect(result.output).toBe(RAW_ANSWER);
  expect(result.memoryCandidates?.length ?? 0).toBe(0);
  expect(result.memoryCandidates ?? []).not.toHaveProperty("memoryChange");
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(memoryFusionFormat(calls.at(-2)!)).toBe(phases.separate);
  expect(calls.some(call => memoryFusionFormat(call) === phases[phase])).toBe(false);
  // A routing deferral happens after the initial entry saw the still-valid fact.
  const afterRemoval = calls.filter(call => memoryFusionFormat(call) !== phases.entry);
  for (const input of afterRemoval) expect(JSON.stringify(input.format ?? {})).not.toContain('"memoryChange"');
});

test("compaction cannot leave a change target pointing at a missing passive fact", async () => {
  const f = await fixture("routing");
  const changeSource = markInvocationContextMessage(projectLongTermMemoryMessage([saved])!);
  const context = (await prepareConversationMemoryAuthoring(f.request, f.requestSteering.snapshot(), changeSource))!;
  expect(context.displayEntries[0]).toHaveProperty("contentAndTagsFrom");
  const policy = { role: "system" as const, content: "routing" };
  const controller = preserveSupervisorMemoryRoutingContext({
    project: messages => messages.filter(message => message !== changeSource), getStages: () => [],
  }, { context, changeSource, instructionAppendix: policy.content });
  expect(() => controller.project([policy, context.message, changeSource])).toThrow("supervisor_memory_routing_context_changed");
});

test("only a terminal decision may carry the offered change field", async () => {
  const f = await fixture("entry");
  const context = await prepareConversationMemoryAuthoring(f.request, f.requestSteering.snapshot());
  const entry = createSupervisorEntryMemoryFormat(createFusedSupervisorEntryFormat(["guide"], presentation), context);
  const route = createSupervisorMemoryRoutingFormat(createSupervisorDecisionFormat({ allowMemoryRecall: true }), context);
  const parseRoute = (text: string) => parseSupervisorDecisionOutput(text, { allowMemoryRecall: true });
  const separate = createSupervisorMemoryCandidatesFormat(context);
  for (const decision of [{ requiresProcedure: true }, { action: "read_skills", skillIds: ["guide"] }]) {
    expect(validateJsonSchemaValue(entry, { decision })).toBeUndefined();
    const output = { decision: { ...decision, memoryChange: change } };
    expect(validateJsonSchemaValue(entry, output)).toBeDefined();
    expect(parseSupervisorEntryMemoryOutput(JSON.stringify(output), ["guide"], presentation, context).ok).toBe(false);
  }
  for (const decision of [{ action: "invoke_role", roleId: "worker", objective: "Compare facts." },
    { action: "recall_memory", query: "writing style" }]) {
    expect(parseRoute(JSON.stringify({ decision })).ok).toBe(true);
    const output = { decision: { ...decision, memoryChange: change } };
    expect(validateJsonSchemaValue(route, output)).toBeDefined();
    expect(parseSupervisorMemoryRoutingOutput(JSON.stringify(output), parseRoute, context).ok).toBe(false);
  }
  const direct = { requiresProcedure: false, responseRecommendation: "Answer briefly.", memoryCandidates: [] };
  const respond = { action: "respond", memoryCandidates: [] };
  const update = { action: "update", target: "k1", requestQuote: "Change my saved preference to one paragraph.",
    content: "Prefer one paragraph for routine explanations." };
  for (const memoryChange of [change, update, null]) {
    expect(validateJsonSchemaValue(entry, { decision: { ...direct, memoryChange } })).toBeUndefined();
    expect(validateJsonSchemaValue(route, { decision: { ...respond, memoryChange } })).toBeUndefined();
    expect(validateJsonSchemaValue(separate, { memoryCandidates: [], memoryChange })).toBeUndefined();
  }
  for (const extra of [{}, { memoryChange: null }]) {
    const output = (decision: object) => JSON.stringify({ decision: { ...decision, ...extra } });
    const parsedEntry = parseSupervisorEntryMemoryOutput(output(direct), ["guide"], presentation, context);
    const parsedRoute = parseSupervisorMemoryRoutingOutput(output(respond), parseRoute, context);
    for (const parsed of [parsedEntry, parsedRoute]) {
      expect(parsed).toMatchObject({ ok: true, decision: { memoryCandidates: [] } });
      if (parsed.ok) expect(parsed.decision.memoryCandidates).not.toHaveProperty("memoryChange");
    }
  }
});

test("the separate Full+ writer limits save refs to its own displayed sources alongside memoryChange", async () => {
  const f = await fixture("separate");
  const prior = (await prepareConversationMemoryAuthoring(f.request, f.requestSteering.snapshot()))!;
  const priorFormat = createSupervisorMemoryCandidatesFormat(prior);
  f.requestSteering.append({ steerId: "style", text: "Also remember I prefer concise answers." });
  const current = (await prepareConversationMemoryAuthoring(f.request, f.requestSteering.snapshot()))!;
  const format = createSupervisorMemoryCandidatesFormat(current);
  const refs = current.sources.map(source => source.ref);
  expect(refs).toHaveLength(2);
  expect(JSON.parse(current.message.content).currentUserSources).toEqual(current.sources);
  const enumPath = "properties.memoryCandidates.items.properties.sourceRef.enum";
  expect(format.schema).toHaveProperty(enumPath, [...refs, null]);
  expect(createSupervisorMemoryCandidatesFormat().schema).not.toHaveProperty(enumPath);
  const output = (sourceRef: string | null) => ({
    memoryCandidates: [{ ...MEMORY_PROPOSAL, target: null, explicitlyRequested: sourceRef !== null, sourceRef }],
    memoryChange: null,
  });
  for (const ref of [...refs, null]) expect(validateJsonSchemaValue(format, output(ref))).toBeUndefined();
  const previous = output(prior.sources[0]!.ref);
  expect(validateJsonSchemaValue(priorFormat, previous)).toBeUndefined();
  expect(validateJsonSchemaValue(format, previous)).toBeDefined();
  expect(validateJsonSchemaValue(priorFormat, output(refs[1]!))).toBeDefined();
});

test("Full access grants no change authority in any of the three authoring contracts", async () => {
  const f = await fixture("entry", "full_access");
  const context = await prepareConversationMemoryAuthoring(f.request, f.requestSteering.snapshot());
  const entry = createFusedSupervisorEntryFormat([], presentation);
  const route = createSupervisorDecisionFormat({ allowMemoryRecall: true });
  expect(createSupervisorEntryMemoryFormat(entry, context)).toEqual(createSupervisorEntryMemoryFormat(entry));
  expect(createSupervisorMemoryRoutingFormat(route, context)).toEqual(createSupervisorMemoryRoutingFormat(route));
  const separate = createSupervisorMemoryCandidatesFormat(context);
  expect(validateJsonSchemaValue(separate, { memoryCandidates: [MEMORY_PROPOSAL] })).toBeUndefined();
  expect(validateJsonSchemaValue(separate, { memoryCandidates: [], memoryChange: change })).toBeDefined();
});
