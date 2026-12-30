import { workerFusedDecision } from "./support/worker-evidence-script.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRequestExecutionScope } from "../request/execution-scope.js";
import { runRequestRunner } from "../request/runner.js";
import {
  createMemoryRecallHarness, FINAL_RESPONSE, jsonMessages, modelMessages, recallCapsules, RECALL_QUERY,
  type RecallModelInput,
} from "./support/memory-recall-runner.js";
import { supervisorFormatName } from "./support/supervisor-model-phases.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const documents = Array.from({ length: 5 }, (_, index) => ({
  skillId: `entry-guide-${index}`, name: `Entry guide ${index}`, description: `Conventions for task ${index}.`,
  content: `CAPTURED_ENTRY_GUIDANCE_${index}: preserve the requested verification.`,
}));

function fixture(options: Parameters<typeof createMemoryRecallHarness>[0]) {
  const harness = createMemoryRecallHarness(options);
  const store = {
    list: vi.fn(() => documents.map(({ content: _content, ...metadata }) => metadata)),
    read: vi.fn((id: string) => documents.find(({ skillId }) => skillId === id)),
  };
  const request = createRequestExecutionScope({
    seed: harness.request, executionPolicy: harness.request.executionPolicy, knowledgeSkillStore: store,
    createWorkerCapabilities: () => harness.request.workerCapabilities.provider,
  });
  return { ...harness, request, store };
}

function finishWorker(input: RecallModelInput) {
  if (input.modelStep === "worker.decision") return workerFusedDecision(input, { action: "return_result" });
  expect(input.modelStep).toBe("worker.result");
  return "The initial check is complete.";
}

test.each([false, true])("the returned-entry selection stays closed through recall (read=%s)", async (read) => {
  const selected = documents.slice(0, 2);
  let selections = 0;
  const selectSkills = vi.fn(() => ++selections === 1 || !read
    ? { action: "continue" }
    : { action: "read_skills", skillIds: selected.map(({ skillId }) => skillId) });
  let routes = 0;
  const f = fixture({
    policy: "supervisor-worker-v1", selectSkills,
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate: () => ({ action: "invoke_role", roleId: "worker", objective: "Check the current request." }),
    decide(input) {
      if (!["supervisor_decision", "supervisor_decision_with_memory_candidates", "supervisor_resume_skill_routing"].includes(supervisorFormatName(input) ?? "")) return finishWorker(input);
      for (const { content } of selected) {
        if (read) expect(JSON.stringify(input.messages)).toContain(content);
        else expect(JSON.stringify(input.messages)).not.toContain(content);
      }
      if (++routes === 1) return { action: "recall_memory", query: RECALL_QUERY };
      expect(recallCapsules(input)).toHaveLength(1);
      return { action: "respond" };
    },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(routes).toBe(3); // Recall, respond, then reconsider with the same recall receipt.
  expect(selectSkills, JSON.stringify(f.gatewayInvoke.mock.calls.map(([i]) => supervisorFormatName(i) ?? i.modelStep))).toHaveBeenCalledTimes(2);
  expect(f.store.list).toHaveBeenCalledTimes(2);
  expect(f.store.read.mock.calls).toEqual(read ? selected.map(({ skillId }) => [skillId]) : []);
  expect(f.memory.retrieve.mock.calls.filter(([input]) => input.query === RECALL_QUERY)).toHaveLength(1);
  expect(f.gatewayInvoke.mock.calls.filter(([input]) => input.modelStep === "worker.decision")).toHaveLength(1);
});

test("each direct Worker and complete plan opens one selection, with no selection between items", async () => {
  let selections = 0;
  let routes = 0;
  const workerSelectionCounts: number[] = [];
  const objective = "Explain the requested verification.";
  const f = fixture({
    policy: "supervisor-worker-v1", enabled: false,
    selectSkills(input) {
      if (selections === 2) {
        expect(jsonMessages(input).filter(({ kind }) => kind === "runtime_child_result").at(-1))
          .toMatchObject({ roleId: "worker", childCallId: "call-4", outcome: "completed" });
      }
      const selected = documents[selections++]!;
      const catalog = modelMessages(input)[0]!.content;
      for (const loaded of documents.slice(0, selections - 1)) expect(catalog).not.toContain(`"${loaded.skillId}"`);
      expect(catalog).toContain(`"${selected.skillId}"`);
      return { action: "read_skills", skillIds: [selected.skillId] };
    },
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate(input) {
      expect(selections).toBe(++routes);
      expect(jsonMessages(input).filter(({ kind }) => kind === "runtime_core_skill_read_v1"))
        .toEqual([expect.objectContaining({
          authority: "passive_reference", purpose: "skill_guidance", document: documents[0],
        })]);
      return { action: "invoke_role", roleId: "worker", objective };
    },
    decide(input) {
      const phase = supervisorFormatName(input);
      if (phase === "supervisor_decision") {
        routes++;
        expect(selections).toBe(routes);
        for (const { content } of documents.slice(0, selections))
          expect(JSON.stringify(input.messages)).toContain(content);
        const returned = jsonMessages(input).filter(({ kind }) => kind === "runtime_child_result");
        expect(returned.at(-1)).toMatchObject({
          roleId: "worker", childCallId: ["call-2", "call-4", "call-5"][routes - 2], outcome: "completed",
        });
        if (routes === 2) return {
          action: "create_plan", plan: { summary: objective, items: [
            { title: "Explain verification", objective },
            { title: "Apply verification", objective: "Apply the verification to the sample." },
          ] },
        };
        expect(returned.slice(1, 3)).toMatchObject([
          { roleId: "worker", childCallId: "call-3", outcome: "completed" },
          { roleId: "worker", childCallId: "call-4", outcome: "completed" },
        ]);
        expect(JSON.stringify(input.format)).not.toContain('"reviewer"');
        if (routes === 3) return { action: "invoke_role", roleId: "worker", objective: "Explain the final check." };
        expect(routes).toBe(4);
        return { action: "respond" };
      }
      if (input.modelStep === "worker.decision") {
        workerSelectionCounts.push(selections);
        return workerFusedDecision(input, { action: "return_result" });
      }
      if (input.modelStep === "worker.result") return "The requested verification is complete.";
      throw new Error(`unexpected_model_step:${input.modelStep}`);
    },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(selections).toBe(4);
  expect(routes).toBe(4);
  expect(workerSelectionCounts).toEqual([1, 2, 2, 3]);
  expect(f.store.list).toHaveBeenCalledTimes(4);
  expect(f.store.read.mock.calls).toEqual(documents.slice(0, 4).map(({ skillId }) => [skillId]));
  // Each read re-enters SUPER with the same returned result; it must route without opening another selection.
  const phases = f.gatewayInvoke.mock.calls.map(([input]) => supervisorFormatName(input) ?? input.modelStep);
  const selectionIndexes = phases.flatMap((phase, index) => phase === "supervisor_skill_selection" ? [index] : []);
  expect(phases.slice(0, 2)).toEqual(["supervisor_fused_entry", "supervisor_fused_routing"]);
  for (const index of selectionIndexes) expect(phases[index + 1]).toBe("supervisor_decision");
});

test("repairing a rejected delegation cannot reopen selection before the child returns", async () => {
  let delegations = 0;
  const selectSkills = vi.fn(() => ({ action: "continue" }));
  const f = fixture({
    policy: "supervisor-worker-v1", enabled: false, selectSkills,
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate(input) {
      expect(supervisorFormatName(input)).toBe("supervisor_fused_routing");
      expect(selectSkills).toHaveBeenCalledOnce();
      return { action: "invoke_role", roleId: ++delegations === 1 ? "unknown-role" : "worker", objective: "Check the request." };
    },
    decide(input) {
      if (["supervisor_decision", "supervisor_decision_with_memory_candidates", "supervisor_resume_skill_routing"].includes(supervisorFormatName(input) ?? "")) return { action: "respond" };
      return finishWorker(input);
    },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(delegations).toBe(2);
  // The no-tool recheck gets the same fused Skill offer, without opening a new selection window.
  expect(f.gatewayInvoke.mock.calls.map(([i]) => supervisorFormatName(i) ?? i.modelStep)).toEqual([
    "supervisor_fused_entry", "supervisor_fused_routing", "supervisor_fused_routing",
    "worker.decision", "worker.result", "supervisor_resume_skill_routing", "supervisor_resume_skill_routing", "supervisor.response",
  ]);
  expect(selectSkills).toHaveBeenCalledTimes(3);
  expect(f.store.list).toHaveBeenCalledTimes(2);
  expect(f.store.read).not.toHaveBeenCalled();
  expect(f.gatewayInvoke.mock.calls.filter(([input]) => input.modelStep === "worker.decision")).toHaveLength(1);
});

test("steering during route selection keeps accepted Skill selection closed", async () => {
  let routes = 0;
  const update = "Answer the updated question without delegating.";
  const selectSkills = vi.fn(() => ({ action: "continue" }));
  const f = fixture({
    policy: "supervisor-worker-v1", enabled: false, selectSkills,
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate(input) {
      if (++routes === 1) {
        expect(f.requestSteering.append({ steerId: "route-update", text: update }).ok).toBe(true);
        return { action: "invoke_role", roleId: "worker", objective: "The obsolete delegated request." };
      }
      expect(JSON.stringify(input.messages)).toContain(update);
      return { action: "respond", responseRecommendation: "Answer the updated question." };
    },
    decide(input) {
      throw new Error(`unexpected model phase: ${input.modelStep}`);
    },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(routes).toBe(2);
  expect(selectSkills).toHaveBeenCalledOnce();
  expect(f.store.list).toHaveBeenCalledOnce();
  expect(f.store.read).not.toHaveBeenCalled();
  expect(f.gatewayInvoke.mock.calls.some(([input]) => input.modelStep === "worker.decision")).toBe(false);
});

test("an empty returned-entry catalog stays closed even when metadata becomes available during recall", async () => {
  let routes = 0;
  const selectSkills = vi.fn(() => ({ action: "continue" }));
  const f = fixture({
    policy: "supervisor-worker-v1", selectSkills,
    classifyProcedure: () => ({ requiresProcedure: true }),
    delegate: () => ({ action: "invoke_role", roleId: "worker", objective: "Check the current request." }),
    decide(input) {
      if (!["supervisor_decision", "supervisor_decision_with_memory_candidates", "supervisor_resume_skill_routing"].includes(supervisorFormatName(input) ?? "")) return finishWorker(input);
      if (++routes === 1) {
        f.store.list.mockReturnValue(documents);
        return { action: "recall_memory", query: RECALL_QUERY };
      }
      expect(recallCapsules(input)).toHaveLength(1);
      return { action: "respond" };
    },
  });
  f.store.list.mockReturnValue([]);
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(routes).toBe(3);
  expect(selectSkills).not.toHaveBeenCalled();
  expect(f.store.list).toHaveBeenCalledTimes(3);
  expect(f.gatewayInvoke.mock.calls.filter(([input]) => input.modelStep === "supervisor.decision")
    .every(([input]) => !JSON.stringify(input.format).includes('"read_skills"'))).toBe(true);
  expect(f.store.read).not.toHaveBeenCalled();
});
