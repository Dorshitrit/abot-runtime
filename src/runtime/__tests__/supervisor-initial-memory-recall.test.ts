import { workerFusedDecision } from "./support/worker-evidence-script.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import * as delegationPrompt from "../steps/supervisor-decision/delegation-prompt.js";
import { createRequestExecutionScope } from "../request/execution-scope.js";
import { builtinKnowledgeSkillStore } from "../knowledge-skills/catalog.js";
import { WHAT_CAN_I_DO_SKILL } from "../knowledge-skills/builtins/what-can-i-do.js";
import { supervisorFormatName } from "./support/supervisor-model-phases.js";
import {
  createMemoryRecallHarness, FINAL_RESPONSE, MEMORY_RECORD, modelMessages, jsonMessages,
  recallCapsules, RECALL_QUERY, REQUEST_PROMPT,
} from "./support/memory-recall-runner.js";
import { PROCEDURE_CAPABILITIES } from "./support/supervisor-procedure-orchestration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

test.each(["found", "empty", "unavailable", "oversized"] as const)(
  "initial recall routes %s before responding with the full receipt", async outcome => {
    const routing = vi.spyOn(delegationPrompt, "buildSupervisorDelegationInstructions");
    let routes = 0;
    const record = outcome === "oversized"
      ? { ...MEMORY_RECORD, content: "WHOLE_LARGE_FACT ".repeat(100) } : MEMORY_RECORD;
    const receiptOutcome = outcome === "oversized" ? "found" : outcome;
    const f = createMemoryRecallHarness({
      policy: "supervisor-worker-v1",
      classifyProcedure: () => ({ requiresProcedure: true }),
      delegate(input) {
        if (++routes === 1) {
          expect(JSON.stringify(input.format)).toContain('"recall_memory"');
          expect(recallCapsules(input)).toEqual([]);
          return { action: "recall_memory", query: RECALL_QUERY };
        }
        const messages = modelMessages(input);
        expect(messages.filter(({ role }) => role !== "system").map(({ role }) => role)).toEqual(["user", "assistant", "tool"]);
        const result = messages.find(({ role }) => role === "tool")!;
        expect(result).toMatchObject({ role: "tool", toolCallId: "recall-1", toolName: "recall_memory" });
        expect(result.content).toContain(receiptOutcome);
        if (outcome === "found" || outcome === "oversized") expect(result.content).toContain(record.content);
        expect(recallCapsules(input)).toHaveLength(1);
        expect(JSON.stringify(input.format)).not.toContain('"recall_memory"');
        return { action: "respond", responseRecommendation: "Answer using the lookup outcome." };
      },
      async retrieve({ query }) {
        if (query === REQUEST_PROMPT) return { available: true, records: [] };
        if (outcome === "unavailable") return { available: false, records: [], reason: "embedding_unavailable" };
        return { available: true, records: outcome === "found" || outcome === "oversized" ? [record] : [] };
      },
      decide: () => { throw new Error("Unexpected legacy decision or child"); },
    });
    await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
    expect(routing.mock.calls.map(([options]) => options.gateRequiresProcedure)).toEqual([true, false, false]);
    expect(f.memory.retrieve.mock.calls.map(([input]) => input.query)).toEqual([REQUEST_PROMPT, RECALL_QUERY]);
    expect(f.getAdapters).not.toHaveBeenCalled();
    const calls = f.gatewayInvoke.mock.calls.map(([input]) => input);
    expect(calls.flatMap(input => supervisorFormatName(input) ?? [])).toEqual([
      "supervisor_fused_entry_with_memory_candidates",
      "supervisor_fused_routing", "supervisor_fused_routing", "supervisor_fused_routing",
    ]);
    for (const input of calls.filter(input => input.modelStep === "supervisor.response")) {
      const action = modelMessages(input).find(message => message.toolCalls?.[0]?.name === "recall_memory");
      expect(JSON.parse(action!.toolCalls![0]!.arguments)).toEqual({ action: "recall_memory", query: RECALL_QUERY });
      expect(recallCapsules(input)).toEqual([expect.objectContaining({
        callId: "call-1", steeringVersion: 0,
        recalls: [expect.objectContaining({ outcome: receiptOutcome, completedChildCount: 0,
          memories: outcome === "found" || outcome === "oversized" ? [record] : [] })],
      })]);
    }
    expect(JSON.stringify(vi.mocked(f.request.onEvent).mock.calls)).not.toContain('"name":"role.delegated"');
    expect(f.request.onAcknowledgement).toHaveBeenCalledOnce();
  },
);

test.each([true, false])("a direct answer with memory enabled=%s never requests an explicit lookup", async enabled => {
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1", enabled,
    classifyProcedure: () => ({ requiresProcedure: false, responseRecommendation: "Answer the question directly." }),
    delegate: () => { throw new Error("Unexpected delegation"); },
    decide: () => { throw new Error("Unexpected legacy routing or child"); },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(f.memory.retrieve.mock.calls.map(([input]) => input.query)).toEqual(enabled ? [REQUEST_PROMPT] : []);
  expect(f.getAdapters).not.toHaveBeenCalled();
  const calls = f.gatewayInvoke.mock.calls.map(([input]) => input);
  expect(calls.filter(input => supervisorFormatName(input) === (enabled
    ? "supervisor_fused_entry_with_memory_candidates" : "supervisor_fused_entry"))).toHaveLength(1);
  expect(calls.flatMap(recallCapsules)).toEqual([]);
});

test("the builtin overview still reaches direct response without adding a final-response capability catalog", async () => {
  const routing = vi.spyOn(delegationPrompt, "buildSupervisorDelegationInstructions");
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1", enabled: false,
    selectSkills: () => ({ action: "read_skills", skillIds: [WHAT_CAN_I_DO_SKILL.skillId] }),
    delegate(input) {
      expect(jsonMessages(input).filter(({ kind }) => kind === "runtime_core_skill_read_v1"))
        .toEqual([expect.objectContaining({
          authority: "passive_reference", purpose: "skill_guidance", document: WHAT_CAN_I_DO_SKILL,
        })]);
      return { action: "respond", responseRecommendation: "Explain supported uses." };
    },
    decide: () => { throw new Error("Unexpected legacy routing or child"); },
  });
  const store = {
    ...builtinKnowledgeSkillStore,
    list: vi.fn(() => builtinKnowledgeSkillStore.list()),
    read: vi.fn((skillId: string) => builtinKnowledgeSkillStore.read(skillId)),
  };
  const request = createRequestExecutionScope({
    seed: { ...f.request, prompt: "What can you do?" }, executionPolicy: f.request.executionPolicy,
    knowledgeSkillStore: store,
    createWorkerCapabilities: () => ({ getDescriptors: () => PROCEDURE_CAPABILITIES, getAdapters: f.getAdapters }),
  });
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(store.read).toHaveBeenCalledExactlyOnceWith(WHAT_CAN_I_DO_SKILL.skillId);
  expect(routing.mock.calls.map(([options]) => options.gateRequiresProcedure)).toEqual([false]);
  const responses = f.gatewayInvoke.mock.calls.map(([input]) => input).filter(input => input.modelStep === "supervisor.response");
  expect(responses).toHaveLength(1);
  expect(jsonMessages(responses[0]!)).toContainEqual(expect.objectContaining({
    kind: "runtime_core_skill_read_v1", document: expect.objectContaining(WHAT_CAN_I_DO_SKILL),
  }));
  expect(jsonMessages(responses[0]!)).not.toContainEqual(expect.objectContaining({ kind: "runtime_supervisor_capability_reference_v1" }));
  expect(f.memory.retrieve).not.toHaveBeenCalled();
  expect(f.getAdapters).not.toHaveBeenCalled();
});

test.each(["found", "empty", "unavailable", "oversized"] as const)(
  "a true re-gate after %s delegates once with the full receipt and no repeat recall", async outcome => {
    let delegations = 0;
    const record = outcome === "oversized" ? { ...MEMORY_RECORD, content: "oversized ".repeat(150) } : MEMORY_RECORD;
    const objective = outcome === "found" ? `Observe current state. Relevant preference: ${record.content}` : "Observe the requested current state.";
    const f = createMemoryRecallHarness({
      policy: "supervisor-worker-v1",
      memoryRecallLimit: 5,
      async retrieve({ query }) {
        if (query === REQUEST_PROMPT) return { available: true, records: [] };
        if (outcome === "unavailable") return { available: false, records: [], reason: "embedding_unavailable" };
        return { available: true, records: outcome === "empty" ? [] : [record] };
      },
      classifyProcedure: () => ({ requiresProcedure: true }),
      delegate(input) {
        if (++delegations === 1) return { action: "recall_memory", query: RECALL_QUERY };
        expect(JSON.stringify(input.format)).not.toContain('"recall_memory"');
        expect(recallCapsules(input)).toEqual([expect.objectContaining({
          recalls: [expect.objectContaining({
            outcome: outcome === "oversized" ? "found" : outcome,
            memories: outcome === "found" || outcome === "oversized" ? [record] : [],
          })],
        })]);
        return { action: "invoke_role", roleId: "worker", objective };
      },
      decide(input) {
        if (input.modelStep === "worker.decision") {
          expect(JSON.stringify(input.messages)).toContain(objective);
          return workerFusedDecision(input, { action: "return_result" });
        }
        if (input.modelStep === "worker.result") return "The assigned observation is unavailable.";
        expect(supervisorFormatName(input)).toBe("supervisor_decision_with_memory_candidates");
        expect(recallCapsules(input)).toHaveLength(1);
        // Returning from a child keeps the established global recall policy.
        expect(JSON.stringify(input.format)).toContain('"recall_memory"');
        return { action: "respond" };
      },
    });
    await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
    const calls = f.gatewayInvoke.mock.calls.map(([input]) => input);
    expect(calls.filter(input => supervisorFormatName(input) === "supervisor_fused_entry_with_memory_candidates")).toHaveLength(1);
    expect(calls.filter(input => input.modelStep === "worker.decision")).toHaveLength(1);
    expect(delegations).toBe(2);
    expect(f.memory.retrieve).toHaveBeenCalledTimes(2);
  },
);

test("a true re-gate can plan and preserve its completed Worker result", async () => {
  let delegations = 0;
  const objective = "Prepare the requested bounded explanation.";
  const result = "The requested explanation is complete.";
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1", classifyProcedure: () => ({ requiresProcedure: true }),
    delegate(input) {
      if (++delegations === 1) return { action: "recall_memory", query: RECALL_QUERY };
      expect(JSON.stringify(input.format)).not.toContain('"recall_memory"');
      expect(recallCapsules(input)).toHaveLength(1);
      expect(JSON.stringify(input.format)).toContain('"create_plan"');
      return { action: "create_plan", plan: { summary: objective, items: [{ title: "Explain the distinction", objective }] } };
    },
    decide(input) {
      if (input.modelStep === "worker.decision") return workerFusedDecision(input, { action: "return_result" });
      if (input.modelStep === "worker.result") return result;
      expect(supervisorFormatName(input)).toBe("supervisor_decision_with_memory_candidates");
      expect(jsonMessages(input)).toContainEqual(expect.objectContaining({
        kind: "runtime_child_result", roleId: "worker", callerCallId: "call-1", outcome: "completed", summary: result,
      }));
      return { action: "respond" };
    },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(delegations).toBe(2);
  expect(f.gatewayInvoke.mock.calls.filter(([input]) => input.modelStep === "worker.decision")).toHaveLength(1);
  expect(f.gatewayInvoke.mock.calls.some(([input]) => input.modelStep === "planner.decision")).toBe(false);
  expect(f.gatewayInvoke.mock.calls.filter(([input]) => supervisorFormatName(input) === "supervisor_fused_entry_with_memory_candidates")).toHaveLength(1);
  expect(f.memory.retrieve.mock.calls.map(([input]) => input.query)).toEqual([REQUEST_PROMPT, RECALL_QUERY]);
});

test("disabled memory does not expose recall at the initial delegation boundary", async () => {
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1", enabled: false,
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate(input) {
      expect(JSON.stringify(input.format)).not.toContain('"recall_memory"');
      return { action: "invoke_role", roleId: "worker", objective: "Observe the requested current state." };
    },
    decide(input) {
      if (input.modelStep === "worker.decision") return workerFusedDecision(input, { action: "return_result" });
      if (input.modelStep === "worker.result") return "No external observation was available.";
      return { action: "respond" };
    },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(f.memory.retrieve).not.toHaveBeenCalled();
});

test.each(["delegation", "retrieval"] as const)(
  "steering during initial %s prevents stale recall evidence from reaching the response", async stage => {
    let gates = 0;
    let delegated = 0;
    const steeringText = "Answer the new question without using the earlier preference.";
    const f = createMemoryRecallHarness({
      policy: "supervisor-worker-v1",
      classifyProcedure: () => { gates += 1; return { requiresProcedure: true }; },
      delegate(input) {
        delegated += 1;
        if (delegated === 2) {
          expect(JSON.stringify(input.messages)).toContain(steeringText);
          expect(recallCapsules(input)).toEqual([]);
          return { action: "respond", responseRecommendation: "Answer the new question." };
        }
        if (stage === "delegation")
          expect(f.requestSteering.append({ steerId: "supersede-recall", text: steeringText }).ok).toBe(true);
        return { action: "recall_memory", query: RECALL_QUERY };
      },
      async retrieve({ query }) {
        if (query === REQUEST_PROMPT) return { available: true, records: [] };
        expect(stage).toBe("retrieval");
        expect(f.requestSteering.append({ steerId: "supersede-recall", text: steeringText }).ok).toBe(true);
        return { available: true, records: [MEMORY_RECORD] };
      },
      decide: () => { throw new Error("Unexpected legacy decision or child"); },
    });
    await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
    expect(gates).toBe(1);
    expect(delegated).toBe(2);
    expect(f.memory.retrieve.mock.calls.map(([input]) => input.query))
      .toEqual(stage === "delegation" ? [REQUEST_PROMPT] : [REQUEST_PROMPT, RECALL_QUERY]);
    expect(f.getAdapters).not.toHaveBeenCalled();
    const responses = f.gatewayInvoke.mock.calls.map(([input]) => input)
      .filter(input => input.modelStep === "supervisor.response");
    for (const input of responses) {
      expect(recallCapsules(input)).toEqual([]);
      expect(JSON.stringify(modelMessages(input))).not.toContain(MEMORY_RECORD.content);
      expect(JSON.stringify(modelMessages(input))).toContain(steeringText);
    }
  },
);
