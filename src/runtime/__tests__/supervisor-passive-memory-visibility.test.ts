import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import type { LongTermMemoryRecord } from "../long-term-memory/contracts.js";
import { isMemoryCandidateWithinLimits } from "../long-term-memory/policies/normalization.js";
import { projectLongTermMemoryMessage } from "../long-term-memory/projection.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { runRequestRunner } from "../request/runner.js";
import {
  createMemoryRecallHarness, FINAL_RESPONSE, MEMORY_RECORD, modelMessages, REQUEST_PROMPT,
  type RecallModelInput,
} from "./support/memory-recall-runner.js";
import { supervisorFormatName } from "./support/supervisor-model-phases.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

// Both facts stay identical. Only a tag on the second record grows by one character.
function passiveRecords(tag: string) {
  const second = { ...MEMORY_RECORD, id: "memory-template", content: "Template identifier: ", tags: ["style"] };
  const base = projectLongTermMemoryMessage([MEMORY_RECORD, second])!;
  const content = second.content + "x".repeat(1_000 - base.content.length);
  return [MEMORY_RECORD, { ...second, content, tags: [tag] }];
}

const control = { tag: "style", size: 1_000 };
const extraTagCharacter = { tag: "styles", size: 1_001 };
const cases = [control, extraTagCharacter];

async function runSupervisor({ tag, size }: typeof cases[number], route: boolean) {
  const records = passiveRecords(tag);
  expect(records.every(isMemoryCandidateWithinLimits)).toBe(true);
  const message = projectLongTermMemoryMessage(records)!;
  expect(message.content).toHaveLength(size);
  const responseRecommendation = "Explain the formatting preference.";
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1",
    retrieve: async () => ({ available: true, records, message }),
    classifyProcedure(input) {
      if (route) return { requiresProcedure: true };
      const author = supervisorFormatName(input) === "supervisor_fused_entry_with_memory_candidates";
      return { requiresProcedure: false, responseRecommendation, ...(author ? { memoryCandidates: [] } : {}) };
    },
    delegate: () => ({ action: "respond", responseRecommendation }),
    decide: () => { throw new Error("Unexpected child or additional decision"); },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(f.memory.retrieve).toHaveBeenCalledOnce();
  const calls = f.gatewayInvoke.mock.calls.map(([input]) => input);
  const entry = calls[0]!;
  expect(supervisorFormatName(entry)).toMatch(/^supervisor_fused_entry/);
  const routing = calls.filter(input => supervisorFormatName(input) === "supervisor_fused_routing");
  expect(routing).toHaveLength(route ? 2 : 0);
  const response = calls.filter(input => input.modelStep === "supervisor.response" && !input.format);
  expect(response).toHaveLength(1);
  const phases = calls.map(input =>
    typeof input.format === "object" && input.format ? input.format.name : input.modelStep,
  );
  return { entry, routing, response: response[0]!, records, phases };
}

function expectPassiveFacts(input: RecallModelInput, records: readonly LongTermMemoryRecord[]) {
  const messages = modelMessages(input);
  expect(messages.filter(m => m.role === "user").map(m => m.content)).toEqual([REQUEST_PROMPT]);
  const references = messages.filter(m => m.role === "system");
  expect(records.map(record => references.filter(m => m.content.includes(record.content)).length)).toEqual([1, 1]);
}

test.each(cases)("SUPER can see both passive facts before deciding whether to route ($size chars)", async row => {
  const { entry, records } = await runSupervisor(row, false);
  expectPassiveFacts(entry, records);
});

test.each(cases)("SUPER can answer directly from the original passive facts ($size chars)", async row => {
  const { response, records } = await runSupervisor(row, false);
  expectPassiveFacts(response, records);
});

test("a one-character tag change alone does not cost another model call for the same direct answer", async () => {
  const baseline = await runSupervisor(control, false);
  const changed = await runSupervisor(extraTagCharacter, false);
  expect(changed.records.map(r => r.content)).toEqual(baseline.records.map(r => r.content));
  const trace = `${baseline.phases.join(", ")} vs ${changed.phases.join(", ")}`;
  expect(changed.phases.length, trace).toBe(baseline.phases.length);
});

test.each(cases)("SUPER routing offers recall and retains both facts through the answer ($size chars)", async row => {
  const { routing, response, records } = await runSupervisor(row, true);
  for (const input of routing) {
    expect(JSON.stringify(input.format)).toContain('"recall_memory"');
    expectPassiveFacts(input, records);
  }
  expectPassiveFacts(response, records);
});

test.each(cases)("only drops passive facts from an entry that cannot fit ($size chars)", async ({ tag }) => {
  const records = passiveRecords(tag);
  const message = projectLongTermMemoryMessage(records)!;
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1",
    retrieve: async () => ({ available: true, records, message }),
    classifyProcedure: () => ({ requiresProcedure: false, responseRecommendation: "Answer directly." }),
    decide: () => { throw new Error("Unexpected child or additional decision"); },
  });
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => {
    const { profile, model } = resolveModelInvocation(input);
    const pressured = input.modelStep === "supervisor.decision" &&
      modelMessages(input).some(m => m.content.includes(MEMORY_RECORD.content));
    return { inputTokens: pressured ? 31_000 : 1_000, profileId: profile.id, provider: profile.provider,
      model, contextWindowTokens: profile.contextWindowTokens, source: "provider_input_token_count" };
  });
  const request = deriveTestRequestExecutionScope(f.request, {
    modelGatewayClient: { ...f.request.modelGatewayClient, countInputTokens },
  });
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  const calls = f.gatewayInvoke.mock.calls.map(([input]) => input);
  expect(calls.filter(input => input.modelStep === "supervisor.decision")).toHaveLength(1);
  const entry = calls[0]!;
  expect(supervisorFormatName(entry)).toBe("supervisor_fused_entry");
  expect(modelMessages(entry).filter(m => m.role === "user").map(m => m.content)).toEqual([REQUEST_PROMPT]);
  expect(modelMessages(entry).some(m => m.content.includes(MEMORY_RECORD.content))).toBe(false);
  expectPassiveFacts(calls.find(i => i.modelStep === "supervisor.response" && !i.format)!, records);
  expect(f.memory.retrieve).toHaveBeenCalledOnce();
});
