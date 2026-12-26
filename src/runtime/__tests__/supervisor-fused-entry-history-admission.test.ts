import { afterEach, beforeEach, expect, test } from "vitest";
import { snapshotSessionMemorySource } from "../../sessions/memory/source.js";
import { createTurnExecutionReceipt } from "../../sessions/memory/turn-execution-receipt.js";
import type { RequestHistoryMessage } from "../context/request-context-contracts.js";
import type { RequestSessionMemory } from "../context/session-memory/contracts.js";
import { selectSessionMemoryProjection } from "../context/session-memory/selection.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import type { SemanticCompactionSourceSlice } from "../context/semantic-compaction/chunking.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runSupervisorDecision } from "../steps/supervisor-decision/run.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { supervisorFormatName } from "./support/supervisor-model-phases.js";
import {
  createProcedureOrchestrationFixture, procedureCapsules, procedureMessages, type ProcedureModelInput,
} from "./support/supervisor-procedure-orchestration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const independent = "What is an RSS feed?";
const approval = "I approve.";
const proposal = "Save the public totals in reports/weekly.csv without replacing existing files.";
const detail = "Proposed action: " + proposal;
const proposalLine = /Proposed action: ([^"\\\n]+)/;
// The turn alone fits the small window. Combined with the entry instructions it does not.
const background = "Rejected draft: replace the existing file.\n" +
  "Breakdown of the weekly totals by region.\n".repeat(280);
const longAnswer = background + detail;

type SourceRange = SemanticCompactionSourceSlice["range"];

function compactHistory(input: ProcedureModelInput, ranges: SourceRange[]) {
  const envelope = procedureCapsules(input)[0]!;
  const whole = input.modelStep === "super.compact.whole_source";
  const capsule = (whole ? envelope : envelope.baseCapsule) as {
    authority: string; sourceSlice: SemanticCompactionSourceSlice;
    sourceAuthority?: string; children?: { digest: string }[];
  };
  expect(capsule.sourceAuthority ?? capsule.authority).toBe("prior_conversation");
  if (input.modelStep === "super.compact.coverage") return JSON.stringify(capsule.sourceSlice.range);
  const merged = capsule.children?.map(child => child.digest).join("\n");
  if (merged === undefined) ranges.push(capsule.sourceSlice.range);
  const source = merged ?? capsule.sourceSlice.content;
  const digest = source.match(proposalLine)?.[0] ?? "No proposed action in this range.";
  return whole ? JSON.stringify({ digest, continuation: digest }) : digest;
}

function withPriorReceipts(history: readonly RequestHistoryMessage[], lastSummary: string) {
  const results = Array.from({ length: 18 }, (_, index) => ({
    executionId: `capability-execution-${index + 1}`, callId: "call-2", invocationAttempt: index + 1,
    capabilityId: "fixture.observe", outcome: "succeeded" as const,
    summary: index === 17 ? lastSummary : "Weekly totals by region. ".repeat(35),
  }));
  const executionReceipt = createTurnExecutionReceipt("prior", results)!;
  const observationContent = JSON.stringify({ kind: "runtime_supervisor_tool_observation_v1", requestId: "prior", results });
  const historyMessages = history.map(message => message.id === "prior-assistant" ? { ...message, executionReceipt } : message);
  const source = snapshotSessionMemorySource({
    messages: historyMessages.map(message => message.id === "prior-assistant" ? { ...message, observationContent } : message),
  });
  const sessionMemory: RequestSessionMemory = {
    snapshot: () => ({ kind: "request_session_memory_v1", source, persistedCheckpointRevision: 0 }),
    project: () => selectSessionMemoryProjection({ sessionId: "procedure-orchestration-session", source }),
    prepare: async () => { throw new Error("unexpected_persistent_compaction"); },
  };
  return { historyMessages, sessionMemory };
}

// The fake provider can delegate only the proposal visible in its own input.
function entryFixture(prompt: string, priorAnswer: string, contextWindowTokens: number, lastSummary?: string) {
  const ranges: SourceRange[] = [];
  const summaries: string[] = [];
  const fixture = createProcedureOrchestrationFixture(input => {
    if (input.modelStep?.startsWith("super.compact.")) return compactHistory(input, ranges);
    const messages = procedureMessages(input);
    const current = messages.at(-1);
    expect(current).toEqual({ role: "user", content: prompt });
    const summary = procedureCapsules(input).find(row => row.authority === "prior_conversation")?.summary;
    const prior = messages.find(message => message.role === "assistant")?.content;
    if (typeof summary === "string") {
      expect(prior).toBeUndefined();
      expect(messages.filter(message => message.role === "user")).toEqual([current]);
      summaries.push(summary);
    }
    const history = typeof summary === "string" ? summary : prior;
    const objective = history?.match(proposalLine)?.[1];
    if (supervisorFormatName(input) === "supervisor_fused_entry") {
      if (current?.content === independent)
        return { requiresProcedure: false, responseRecommendation: "Explain RSS." };
      if (!objective)
        return { requiresProcedure: false, responseRecommendation: "Ask which action to approve." };
      return { requiresProcedure: true };
    }
    expect(supervisorFormatName(input)).toBe("supervisor_fused_routing");
    return { action: "invoke_role", roleId: "worker", objective };
  });
  const policy = fixture.request.modelPolicy!;
  const runner = fixture.request.runnerConfig;
  const historyMessages = fixture.request.historyMessages.map(message => {
    if (message.id === "prior-user") return { ...message, content: "Propose a way to save the weekly totals." };
    if (message.id === "prior-assistant") return { ...message, content: priorAnswer };
    return message;
  });
  const request = deriveTestRequestExecutionScope(fixture.request, {
    prompt,
    ...projectSuperCompactionConfiguration({
      runnerConfig: { ...runner, steps: { ...runner.steps, "context.compact": { timeoutMs: 20_000 } } },
      modelPolicy: { ...policy, profiles: { test: { ...policy.profiles!.test!, contextWindowTokens } } },
    }, fixture.request.executionPolicy.authority),
    ...(lastSummary ? withPriorReceipts(historyMessages, lastSummary) : { historyMessages }),
  });
  return {
    invoke: fixture.invoke, steering: fixture.requestSteering,
    verify(compacted: boolean, delegated: boolean) {
      const calls = fixture.invoke.mock.calls.map(([input]) => input);
      const stages = delegated ? ["supervisor_fused_entry", "supervisor_fused_routing"] : ["supervisor_fused_entry"];
      expect(calls.slice(-stages.length).map(supervisorFormatName)).toEqual(stages);
      if (compacted) {
        // One traversal of the source, even if the model had to process multiple windows.
        expect(ranges.length).toBeGreaterThan(0);
        let nextByte = 0;
        for (const range of ranges) {
          expect(range.startByte).toBe(nextByte);
          nextByte = range.endByteExclusive;
        }
        expect(nextByte).toBe(ranges[0]!.totalBytes);
        expect(summaries).toHaveLength(stages.length);
        expect(new Set(summaries).size).toBe(1);
      } else {
        expect(calls).toHaveLength(stages.length);
        expect(summaries).toHaveLength(0);
      }
      expect(fixture.getAdapters).not.toHaveBeenCalled();
    },
    run: () => runSupervisorDecision(request, {
      call: { rootCallId: "root", callId: "root", parentCallId: null, depth: 0, invocationAttempt: 1 },
      toolResults: { sourceRevision: 0, results: [] },
    }),
  };
}

const cases = [
  { name: "short history", answer: detail, window: 8_000, compacted: false },
  { name: "long history that fits", answer: longAnswer, window: 64_000, compacted: false },
  { name: "long history under pressure", answer: longAnswer, window: 8_000, compacted: true },
];

test.each([false, true])("a missing proposal remains unresolved with compaction=%s", async compacted => {
  const f = entryFixture(approval, compacted ? background : "Rejected draft: replace the existing file.", 8_000);
  const result = await f.run();
  expect(result.decision).toMatchObject({ action: "respond", responseRecommendation: "Ask which action to approve." });
  f.verify(compacted, false);
});

test.each(cases)("a self-contained request reaches fused entry with $name", async ({ answer, window, compacted }) => {
  const f = entryFixture(independent, answer, window);
  const result = await f.run();
  expect(result.decision).toMatchObject({ action: "respond", responseRecommendation: "Explain RSS." });
  f.verify(compacted, false);
});

test.each(cases)("approval keeps the original target and restriction with $name", async ({ answer, window, compacted }) => {
  const f = entryFixture(approval, answer, window);
  const result = await f.run();
  expect(result.decision).toMatchObject({ action: "invoke_role", roleId: "worker", objective: proposal });
  f.verify(compacted, true);
});

test.each([approval, independent])("large prior receipts fold once and stay separate from the current request %s", async prompt => {
  const f = entryFixture(prompt, "Use the proposal in the report?", 8_000, detail);
  const result = await f.run();
  expect(result.decision).toMatchObject(prompt === approval
    ? { action: "invoke_role", roleId: "worker", objective: proposal }
    : { action: "respond", responseRecommendation: "Explain RSS." });
  f.verify(true, prompt === approval);
});

test("steering during the fold prevents the superseded approval from reaching routing", async () => {
  const f = entryFixture(approval, longAnswer, 8_000);
  f.invoke.mockImplementationOnce(async input => {
    expect(input.modelStep).toMatch(/^super\.compact\./);
    f.steering.append({ steerId: "cancel-approval", text: "Wait, do not save anything." });
    return { text: compactHistory(input, []), meta: {} };
  });
  await expect(f.run()).rejects.toThrow("model_step_steering_superseded");
  expect(f.invoke.mock.calls.some(([input]) => input.modelStep === "supervisor.decision")).toBe(false);
});
