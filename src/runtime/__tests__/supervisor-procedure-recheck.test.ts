import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ModelInputBudgetExceededError } from "../context/request-context-budget.js";
import { ModelOutputIncompleteError } from "../model/provider-completion.js";
import { STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS } from "../model/repair-prompts.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRequestExecutionScope } from "../request/execution-scope.js";
import { runRequestRunner } from "../request/runner.js";
import { createMemoryRecallHarness, FINAL_RESPONSE, RECALL_QUERY } from "./support/memory-recall-runner.js";
import { defaultSupervisorPresentation, supervisorFormatName } from "./support/supervisor-model-phases.js";
import {
  createProcedureOrchestrationFixture, PROCEDURE_CAPABILITIES, procedureMessages,
  type ProcedureModelInput,
} from "./support/supervisor-procedure-orchestration-fixture.js";
import { runnerConfig } from "./support/supervisor-runner-model-phases.js";
import { workerFusedDecision } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const entry = "supervisor_fused_entry";
const route = "supervisor_fused_routing";
const resume = "supervisor_decision";
const response = "supervisor.response";
const answer = "Final answer.";
const prompt = "Check the current state of the requested target.";
const proposal = "Answer from the preceding conversation.";
const clarification = "Ask which target to inspect.";
const update = "Skip the observation and answer the new question.";

function phase(input: ProcedureModelInput) {
  return supervisorFormatName(input) ?? input.modelStep;
}

type Step = "worker" | "finish" | "clarify" | "over_budget" | "invalid" | "cutoff";
type Options = Readonly<{
  tool?: "succeeded" | "failed";
  steerDuringRoute?: number;
}>;

async function runFlow(steps: readonly Step[], options: Options = {}) {
  const execute = vi.fn(async () => {
    if (options.tool === "failed") return {
      outcome: "failed" as const, summary: "Observation failed.", failureOutcomeFingerprint: null,
    };
    return { outcome: "succeeded" as const, summary: "The target is available." };
  });
  const routes: ProcedureModelInput[] = [];
  const f = createProcedureOrchestrationFixture(input => {
    const current = phase(input);
    switch (current) {
      case entry:
        if (!steps.length) return { requiresProcedure: false, responseRecommendation: proposal };
        return { requiresProcedure: true };
      case route:
      case resume: {
        const step = steps[routes.length];
        routes.push(input);
        if (!step) throw new Error("Unexpected extra Supervisor routing turn");
        if (input.modelStep !== "supervisor.decision") throw new Error("Unexpected routing model step");
        if (step === "over_budget") throw new ModelInputBudgetExceededError("No room", input.modelStep);
        if (step === "invalid") return { action: "invalid" };
        if (step === "cutoff") throw new ModelOutputIncompleteError({
          outputLength: 0, steeringVersion: 0, providerCompletionReason: "length",
        }, input.modelStep);
        if (routes.length === options.steerDuringRoute)
          expect(f.requestSteering.append({ steerId: "new", text: update }).ok).toBe(true);
        const presentation = defaultSupervisorPresentation(input);
        if (step === "worker") return {
          action: "invoke_role", roleId: "worker", objective: "Observe the current state.",
          workerCapabilityScope: { catalogGroupIds: ["read"] }, ...presentation,
        };
        if (current === resume) return { action: "respond" };
        return { action: "respond", responseRecommendation: step === "clarify" ? clarification : proposal, ...presentation };
      }
      case "worker.decision":
        if (options.tool && execute.mock.calls.length === 0)
          return workerFusedDecision(input, {
            action: "invoke_capability", capabilityId: "fixture.observe", intent: "Inspect the target.",
          });
        return workerFusedDecision(input, { action: "return_result" });
      case "capability.controls": return { action: "invoke_capability", controls: {} };
      case "worker.result": return "Worker returned its assessment.";
      case response: return answer;
      default: throw new Error(`Unexpected model phase ${current}`);
    }
  });
  const request = createRequestExecutionScope({
    seed: { ...f.request, prompt, runnerConfig },
    executionPolicy: f.request.executionPolicy,
    createWorkerCapabilities: () => ({
      getDescriptors: () => PROCEDURE_CAPABILITIES,
      getAdapters: () => PROCEDURE_CAPABILITIES.map(descriptor => ({ descriptor, execute })),
    }),
  });
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: answer });
  const calls = f.invoke.mock.calls.map(([input]) => input);
  const workers = vi.mocked(request.onEvent).mock.calls.filter(([name, event]) =>
    name === "role.delegated" && event?.callerRole === "supervisor" && event.childRole === "worker",
  ).length;
  expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(answer);
  expect(request.onAcknowledgement).toHaveBeenCalledTimes(workers ? 1 : 0);
  expect(routes).toHaveLength(steps.length);
  expect(execute).toHaveBeenCalledTimes(options.tool ? 1 : 0);
  return { phases: calls.map(phase), routes, workers, finalInput: JSON.stringify(calls.at(-1)?.messages) };
}

test("a direct answer skips routing entirely", async () => {
  const { phases } = await runFlow([]);
  expect(phases).toEqual([entry, response]);
});

test("a recheck over the input limit leaves the original answer proposal intact", async () => {
  const { phases, finalInput } = await runFlow(["finish", "over_budget"]);
  expect(phases).toEqual([entry, route, route, response]);
  expect(finalInput).toContain(proposal);
});

test("a truncated recheck preserves the original recommendation", async () => {
  const { phases, finalInput } = await runFlow(["finish", "cutoff"]);
  expect(phases).toEqual([entry, route, route, response]);
  expect(finalInput).toContain(proposal);
});

test("exhausted format repairs on the optional turn retain the accepted no-tool response", async () => {
  const rejected = Array<Step>(1 + STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS).fill("invalid");
  const { phases, workers } = await runFlow(["worker", "finish", ...rejected]);
  expect(phases).toEqual([entry, route, "worker.decision", "worker.result", resume,
    ...rejected.map(() => resume), response]);
  expect(workers).toBe(1);
});

test("a premature response can become a real delegation without another entry decision", async () => {
  const { phases, workers, finalInput } = await runFlow(["finish", "worker", "finish"], { tool: "succeeded" });
  expect(phases.slice(0, 4)).toEqual([entry, route, route, "worker.decision"]);
  expect(phases.slice(-2)).toEqual([resume, response]);
  expect(workers).toBe(1);
  expect(finalInput).not.toContain(proposal);
});

test("the same routing contract permits clarification instead of forcing a tool", async () => {
  const { phases, routes, workers, finalInput } = await runFlow(["finish", "clarify"]);
  expect(phases).toEqual([entry, route, route, response]);
  expect(workers).toBe(0);
  expect(routes[1]!.format).toEqual(routes[0]!.format);
  const [first, second] = routes.map(procedureMessages);
  expect(second!.filter(m => m.role === "system")).not.toEqual(first!.filter(m => m.role === "system"));
  expect(second!.filter(m => m.role === "user" && m.content === prompt)).toHaveLength(1);
  expect(finalInput).toContain(clarification);
  expect(finalInput).not.toContain(proposal);
});

test("a no-tool Worker can be followed by another Worker but never a second recheck", async () => {
  const { phases, workers, routes } = await runFlow(["worker", "finish", "worker", "finish"]);
  expect(workers).toBe(2);
  // The second Worker has a dependency result, so the Runtime assembles its report.
  expect(phases).toEqual([entry, route, "worker.decision", "worker.result", resume, resume,
    "worker.decision", resume, response]);
  expect(routes[2]!.format).toEqual(routes[1]!.format);
  const policy = routes.map(input => procedureMessages(input)[0]!.content);
  const reminder = policy[2]!.slice(policy[1]!.length).trim();
  expect(reminder.length).toBeGreaterThan(0);
  expect(policy[2]).toContain(policy[1]);
  expect(policy[3]).not.toContain(reminder);
  expect(JSON.stringify(procedureMessages(routes[3]!))).not.toContain(reminder);
});

test.each(["succeeded", "failed"] as const)("a %s tool attempt bypasses reconsideration", async tool => {
  const { phases, workers } = await runFlow(["worker", "finish"], { tool });
  expect(workers).toBe(1);
  expect(phases).toContain("capability.controls");
  expect(phases.filter(p => p === resume)).toHaveLength(1);
  expect(phases.slice(-2)).toEqual([resume, response]);
});

test.each([1, 2])("steering during routing turn %i invalidates the earlier classification and delegation", async turn => {
  const steps: Step[] = turn === 1 ? ["worker", "clarify"] : ["finish", "worker", "clarify"];
  const { phases, workers, finalInput } = await runFlow(steps, { steerDuringRoute: turn });
  expect(workers).toBe(0);
  expect(phases.filter(p => p === entry)).toHaveLength(1);
  expect(finalInput).toContain(update);
  expect(finalInput).toContain(clarification);
  expect(finalInput).not.toContain(proposal);
});

test("an initial memory lookup preserves the current procedure decision and the one recheck limit", async () => {
  const classify = vi.fn(() => ({ requiresProcedure: true }));
  const delegate = vi.fn()
    .mockReturnValueOnce({ action: "recall_memory", query: RECALL_QUERY })
    .mockReturnValueOnce({ action: "respond", responseRecommendation: proposal })
    .mockReturnValue({ action: "respond", responseRecommendation: clarification });
  const f = createMemoryRecallHarness({
    policy: "supervisor-worker-v1", classifyProcedure: classify, delegate,
    decide: () => { throw new Error("Unexpected additional decision"); },
  });
  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: FINAL_RESPONSE });
  expect(classify).toHaveBeenCalledOnce();
  expect(delegate).toHaveBeenCalledTimes(3);
  const routing = f.gatewayInvoke.mock.calls.map(([input]) => input).filter(input => phase(input) === route);
  expect(routing).toHaveLength(3);
  expect(JSON.stringify(routing[2]!.messages)).toContain(RECALL_QUERY);
  expect(JSON.stringify(routing[2]!.messages)).not.toContain(proposal);
});
