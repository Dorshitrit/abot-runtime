import { afterEach, beforeEach, expect, test } from "vitest";
import { observeExternalResult } from "../adapters/registered-tool-worker-capabilities/result-observer.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { RoleCapabilityExecution } from "../orchestration/role-calls/index.js";
import {
  allocateExecutionResultWindow,
  projectExecutionResultBudgetCharacters,
  resolveExecutionResultBudget,
  type ExecutionResultBudget,
} from "../steps/execution-agent/capability-result-budget.js";
import {
  buildExecutionCapabilityResultSource,
  createExecutionResultSourceInputProjection,
} from "../steps/execution-agent/capability-result-context.js";
import {
  EXECUTION_RESULT_WINDOW_KIND,
  buildExecutionResultWindowNotice,
  isWindowedViewOfAdapterResult,
  matchesExecutionAdapterResultView,
  omitRepresentedExecutionOutputPreview,
  projectWindowedAdapterResult,
} from "../context/execution-result-window.js";
import { buildExecutionDecisionContractMessage } from "../steps/execution-agent/decision-contract-context.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { buildExecutionContinuationMessages } from "../steps/execution-agent/state-context.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { executionPrefixCachePolicy } from "./support/execution-prefix-cache-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

type Fixture = Awaited<ReturnType<typeof createControlsEvidenceFixture>>;
type TextFields = Readonly<{ output: string; stdout?: string; stderr?: string }>;

/** 100 tokens are 200 ASCII characters under the default estimate. */
const SMALL_BUDGET: ExecutionResultBudget = { tokens: 100 };

function settledExecution(executionId: string, fields: TextFields): RoleCapabilityExecution {
  return {
    executionId, callId: "call-1", invocationAttempt: 1, capabilityId: "evidence.read",
    declaredEffect: "observation", controlsJson: "{}", status: "settled", outcome: "succeeded",
    outcomeFingerprint: null, observedEffect: "observation", summary: "Read.",
    exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "evidence.read", producedNewInformation: true, ...fields },
    },
  };
}

/** One registered tool result, committed through the ledger like a real read. */
async function addRegisteredResult(f: Fixture, output: string, summary?: string): Promise<RoleCapabilityExecution> {
  const call = activeEvidenceCall(f.ledger.current());
  const observed = observeExternalResult({
    status: "executed", effect: "read_only", completionActions: [],
    result: { ok: true, tool: "evidence.read", output, producedNewInformation: true },
  }, "read_only", call.parentCallId === null).result;
  await f.commit({
    authority: "active_role", type: "begin_capability_execution",
    callId: call.callId, invocationAttempt: call.activationCount,
    capabilityId: "evidence.read", declaredEffect: "observation",
    intent: "Read exact evidence.", controlsJson: "{}",
  });
  await f.commit({
    authority: "runtime", type: "settle_capability_execution", callId: call.callId,
    executionId: f.ledger.current().state.capabilityExecutions.at(-1)!.executionId,
    ...observed, ...(summary === undefined ? {} : { summary }),
  });
  return f.ledger.current().state.capabilityExecutions.at(-1)!;
}

/** A little more text than the budget shows, and still within the adapter's own result size limit. */
function overBudgetEvidence(limit: number): string {
  const row = "evidence row\n";
  return row.repeat(Math.ceil(limit / row.length) + 40);
}

function readResultView(message: { content: string }) {
  return JSON.parse(message.content).result;
}

test("a result within the budget is shown whole", () => {
  expect(allocateExecutionResultWindow(settledExecution("a", { output: "x".repeat(200) }), SMALL_BUDGET)).toBeUndefined();
});

test("only the result that exceeds the budget is cut, whatever else its batch returned", () => {
  const batch = [
    settledExecution("fits", { output: "x".repeat(150) }),
    settledExecution("exceeds", { output: "y".repeat(250) }),
    settledExecution("also-fits", { output: "z".repeat(150) }),
  ];
  const windows = batch.map((execution) => allocateExecutionResultWindow(execution, SMALL_BUDGET));
  expect(windows[0]).toBeUndefined();
  expect(windows[1]).toMatchObject({ shownCharacters: 200, totalCharacters: 250 });
  expect(windows[2]).toBeUndefined();
});

test("text that costs more tokens per character gets fewer characters", () => {
  const ascii = allocateExecutionResultWindow(settledExecution("a", { output: "x".repeat(500) }), SMALL_BUDGET);
  const hebrew = allocateExecutionResultWindow(settledExecution("a", { output: "ש".repeat(500) }), SMALL_BUDGET);
  expect(ascii!.shownCharacters).toBe(200);
  expect(hebrew!.shownCharacters).toBe(100);
});

test("output, stdout and stderr of one result share the budget in that order", () => {
  const execution = settledExecution("a", { output: "o".repeat(150), stdout: "s".repeat(150), stderr: "e".repeat(10) });
  expect(allocateExecutionResultWindow(execution, SMALL_BUDGET)).toEqual({
    shownByField: { output: 150, stdout: 50, stderr: 0 }, shownCharacters: 200, totalCharacters: 310,
  });
});

test("a consumer that expects the exact result recognizes only its declared window", () => {
  const execution = settledExecution("a", { output: "o".repeat(150), stdout: "s".repeat(150) });
  const exact = execution.exactResult!;
  const window = allocateExecutionResultWindow(execution, SMALL_BUDGET)!;
  const shown = projectWindowedAdapterResult(exact, window);
  const presentation = buildExecutionResultWindowNotice(window, exact);
  expect(isWindowedViewOfAdapterResult({ adapterResult: shown, presentation }, exact)).toBe(true);
  // A cut that is not declared, changed text and a changed non-text field are all rejected.
  expect(isWindowedViewOfAdapterResult({ adapterResult: shown }, exact)).toBe(false);
  const changedText = { ...shown, result: { ...(shown as { result: object }).result, output: "x".repeat(10) } };
  expect(isWindowedViewOfAdapterResult({ adapterResult: changedText, presentation }, exact)).toBe(false);
  const changedOutcome = { ...shown, result: { ...(shown as { result: object }).result, ok: false } };
  expect(isWindowedViewOfAdapterResult({ adapterResult: changedOutcome, presentation }, exact)).toBe(false);
});

test("only a nonempty preview already visible in the presented output may be omitted", () => {
  const preview = "🧵 the exact text";
  const eventMeta = { operation: "read", outputPreview: preview, outputPreviewTruncated: true };
  const data = { range_ref: "observed-range", eventMeta };
  const result = { ok: true, tool: "test-tool", producedNewInformation: true, output: `Header\n${preview}\nrest`, data };
  const exact = { kind: "registered_tool_execution_result_v1", authority: "registered_plugin",
    status: "executed", result } as const;
  const visible = omitRepresentedExecutionOutputPreview(exact);
  const remainingData = { ...data, eventMeta: { operation: "read", outputPreviewTruncated: true } };
  expect(visible).toEqual({ ...exact, result: { ...result, data: remainingData } });
  expect(exact.result.data.eventMeta.outputPreview).toBe(preview);
  expect(matchesExecutionAdapterResultView(visible, exact)).toBe(true);
  expect(matchesExecutionAdapterResultView(exact, exact)).toBe(true);
  for (const alteredData of [
    { ...remainingData, range_ref: "another-range" },
    { ...remainingData, eventMeta: { operation: "read" } },
    { ...remainingData, eventMeta: { ...eventMeta, outputPreview: "the exact" } },
  ]) {
    expect(matchesExecutionAdapterResultView({ ...exact, result: { ...result, data: alteredData } }, exact)).toBe(false);
  }
  for (const outputPreview of ["", "🧵 the Exact text", result.output + "!"]) {
    const distinct = { ...exact, result: { ...result, data: { ...data, eventMeta: { ...eventMeta, outputPreview } } } };
    expect(omitRepresentedExecutionOutputPreview(distinct)).toBe(distinct);
    expect(matchesExecutionAdapterResultView(visible, distinct)).toBe(false);
  }
});

test("cut results retain independent previews even if the complete original contained them", () => {
  const output = "header: initially visible text; more text afterwards";
  const base = { kind: "registered_tool_execution_result_v1", authority: "registered_plugin",
    status: "executed", result: { ok: true, tool: "read", producedNewInformation: true, output } } as const;
  const length = output.indexOf(";");
  const window = { shownByField: { output: length }, shownCharacters: length, totalCharacters: output.length };
  const presentation = buildExecutionResultWindowNotice(window, base);
  for (const preview of ["initially", "text; more", "afterwards"]) {
    const data = { eventMeta: { outputPreview: preview, source: true } };
    const exact = { ...base, result: { ...base.result, data } };
    const shown = projectWindowedAdapterResult(exact, window);
    const omitted = { ...exact, result: { ...exact.result, output: output.slice(0, length), data: { eventMeta: { source: true } } } };
    const canOmit = preview === "initially";
    expect(omitRepresentedExecutionOutputPreview(shown)).toEqual(canOmit ? omitted : shown);
    expect(isWindowedViewOfAdapterResult({ adapterResult: shown, presentation }, exact)).toBe(true);
    expect(isWindowedViewOfAdapterResult({ adapterResult: omitted, presentation }, exact)).toBe(canOmit);
    expect(matchesExecutionAdapterResultView(omitted, exact)).toBe(false);
  }
});

test("the agent reads the cut text with a notice while the ledger source stays whole", async () => {
  const f = await createControlsEvidenceFixture();
  const budget = resolveExecutionResultBudget(f.request);
  const limit = projectExecutionResultBudgetCharacters(budget);
  const output = overBudgetEvidence(limit);
  const execution = await addRegisteredResult(f, output);
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);

  const shown = readResultView(buildExecutionContinuationMessages(head, call, [], [], budget).at(-1)!);
  expect(shown.adapterResult.result.output).toBe(output.slice(0, limit));
  expect(shown.presentation.kind).toBe(EXECUTION_RESULT_WINDOW_KIND);
  expect(shown.presentation.notice).toContain(limit.toLocaleString("en-US"));
  expect(shown.presentation.notice).toContain(output.length.toLocaleString("en-US"));

  const whole = readResultView(buildExecutionContinuationMessages(head, call).at(-1)!);
  expect(whole.adapterResult.result.output).toBe(output);
  expect(whole).not.toHaveProperty("presentation");
  const canonical = JSON.parse(buildExecutionCapabilityResultSource(head, execution).content);
  expect(readResultView(canonical).adapterResult.result.output).toBe(output);
});

test("the compactor reads a cut result exactly as the agent saw it and other sources unchanged", async () => {
  const f = await createControlsEvidenceFixture();
  const budget = resolveExecutionResultBudget(f.request);
  const output = overBudgetEvidence(projectExecutionResultBudgetCharacters(budget));
  const small = await addRegisteredResult(f, "short evidence", "An independent summary.");
  const large = await addRegisteredResult(f, output);
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const projectInput = createExecutionResultSourceInputProjection(head, call.callId, budget);

  const stored = buildExecutionCapabilityResultSource(head, large);
  const input = projectInput(stored);
  const agentView = buildExecutionContinuationMessages(head, call, [], [], budget).at(-1)!;
  expect(input.sourceRef).toBe(stored.sourceRef);
  expect(input.content).toBe(JSON.stringify(agentView));
  expect(input.sourceFingerprint).toBe(hash(input.content));
  expect(readResultView(JSON.parse(input.content)).adapterResult.result.output.length).toBeLessThan(output.length);
  // The stored identity is the canonical result, so approval restore and digests still bind to it.
  expect(readResultView(JSON.parse(stored.content)).adapterResult.result.output).toBe(output);

  const untouched = buildExecutionCapabilityResultSource(head, small);
  expect(projectInput(untouched)).toBe(untouched);
});

test("the decision contract states the budget and the decision input shows the same cut", async () => {
  const f = await createControlsEvidenceFixture({ modelPolicy: executionPrefixCachePolicy });
  const budget = resolveExecutionResultBudget(f.request);
  const limit = projectExecutionResultBudgetCharacters(budget);
  await addRegisteredResult(f, "x".repeat(limit + 500));
  const head = f.ledger.current();
  const input = buildExecutionAgentInput(f.request, {
    head, call: activeEvidenceCall(head), steeringSnapshot: f.steering.snapshot(),
    includeAcknowledgement: false, includeTitle: false, allowPlanner: true, allowAuditor: true,
  });
  const contract = runtimeCapsule(input.messages, "runtime_execution_decision_contract_v1") as {
    limits: Record<string, unknown>;
  };
  expect(contract.limits.resultBudgetChars).toBe(limit);
  const result = input.messages.find(({ role }) => role === "tool")!;
  expect(readResultView(result).adapterResult.result.output).toHaveLength(limit);
});

test("a decision without offered capabilities keeps its limits unchanged", () => {
  const message = buildExecutionDecisionContractMessage({
    requestId: "request", callId: "call-1", activationCount: 1,
    instructions: {} as never, contract: { capabilities: [] } as never,
    remainingExecutions: 3, resultBudgetCharacters: 500,
  });
  expect(JSON.parse(message.content).limits).not.toHaveProperty("resultBudgetChars");
});
