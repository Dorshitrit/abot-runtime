import { afterEach, beforeEach, expect, test } from "vitest";
import { observeExternalResult } from "../adapters/registered-tool-worker-capabilities/result-observer.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { CanonicalToolExecutionResult } from "../orchestration/capability-adapters/result.js";
import type { RoleCapabilityExecution } from "../orchestration/role-calls/index.js";
import {
  buildExecutionCapabilityResultSource,
  createExecutionResultSourceInputProjection,
} from "../steps/execution-agent/capability-result-context.js";
import {
  matchesExecutionAdapterResultView,
  omitRepresentedExecutionOutputPreview,
  projectVisibleExecutionEvidence,
} from "../context/execution-result-window.js";
import { buildExecutionDecisionContractMessage } from "../steps/execution-agent/decision-contract-context.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { buildExecutionContinuationMessages } from "../steps/execution-agent/state-context.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { executionPrefixCachePolicy } from "./support/execution-prefix-cache-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

type Fixture = Awaited<ReturnType<typeof createControlsEvidenceFixture>>;
type TextFields = Pick<CanonicalToolExecutionResult, "content" | "stdout" | "stderr" | "change">;

function settledExecution(executionId: string, fields: TextFields): RoleCapabilityExecution {
  return {
    executionId, callId: "call-1", invocationAttempt: 1, capabilityId: "evidence.read",
    declaredEffect: "observation", controlsJson: "{}", status: "settled", outcome: "succeeded",
    outcomeFingerprint: null,
    exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "evidence.read", producedNewInformation: true, ...fields },
    },
  };
}

/** One registered tool result, committed through the ledger like a real read. */
async function addRegisteredResult(f: Fixture, content: string, summary?: string): Promise<RoleCapabilityExecution> {
  const call = activeEvidenceCall(f.ledger.current());
  const observed = observeExternalResult({
    status: "executed", effect: "read_only", completionActions: [],
    result: { ok: true, tool: "evidence.read", content: content, producedNewInformation: true },
  }, "read_only").result;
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

function readResultView(message: { content: string }) {
  return JSON.parse(message.content).result;
}

test.each(["content", "stdout", "stderr", "change"] as const)(
  "the exact view rejects incomplete or altered %s, including Unicode tails",
  field => {
    const content = "a".repeat(40_000) + "\r\nסוף 🧵";
    const fields = (text: string) => field === "change" ? { change: { content: text, summary: "Changed" } } : { [field]: text };
    const receipt = (text: string) => settledExecution("a", { content: "Read.", ...fields(text) }).exactResult!;
    const exact = receipt(content);
    expect(matchesExecutionAdapterResultView(receipt(content), exact)).toBe(true);
    expect(matchesExecutionAdapterResultView(receipt(content.slice(0, 32_000)), exact)).toBe(false);
    expect(matchesExecutionAdapterResultView(receipt(content + "!"), exact)).toBe(false);
    expect(projectVisibleExecutionEvidence({ adapterResult: exact })).toEqual({ adapterResult: exact });
  },
);

test("only a nonempty preview already visible in the presented content may be omitted", () => {
  const preview = "🧵 the exact text";
  const eventMeta = { operation: "read", outputPreview: preview, outputPreviewTruncated: true };
  const data = { range_ref: "observed-range", eventMeta };
  const result = { ok: true, tool: "test-tool", producedNewInformation: true, content: `Header\n${preview}\nrest`, data };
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
  for (const outputPreview of ["", "🧵 the Exact text", result.content + "!"]) {
    const distinct = { ...exact, result: { ...result, data: { ...data, eventMeta: { ...eventMeta, outputPreview } } } };
    expect(omitRepresentedExecutionOutputPreview(distinct)).toBe(distinct);
    expect(matchesExecutionAdapterResultView(visible, distinct)).toBe(false);
  }
});

test.each(["stdout", "stderr", "change"])("only a complete preview in visible %s may be omitted", (field) => {
  const preview = "exact text\r\nsecond line";
  const content = `header\n${preview}\ntail`;
  const data = { eventMeta: { operation: "write" } };
  const result = { ok: true, tool: "test-tool", producedNewInformation: true, content: "Receipt.", data,
    ...(field === "change" ? { change: { content } } : { [field]: content }) };
  const omitted = { kind: "registered_tool_execution_result_v1", authority: "registered_plugin",
    status: "executed", result } as const;
  for (const outputPreview of [preview, preview.replace("\r\n", "\n"), preview + "!"]) {
    const original = { ...omitted, result: { ...result, data: { ...data, eventMeta: { ...data.eventMeta, outputPreview } } } };
    const matched = outputPreview === preview;
    expect(omitRepresentedExecutionOutputPreview(original)).toEqual(matched ? omitted : original);
    expect(matchesExecutionAdapterResultView(omitted, original)).toBe(matched);
  }
});

test("each result stays intact before context admission, irrespective of its share of the window", async () => {
  const f = await createControlsEvidenceFixture();
  const contents = ["short", "תצפית 🧵\n".repeat(5_000), "x".repeat(95_000) + "\nlast line"];
  for (const content of contents) await addRegisteredResult(f, content);
  const messages = buildExecutionContinuationMessages(f.ledger.current()).filter(message => message.role === "tool");
  const views = messages.map(readResultView);
  expect(views.map(row => row.adapterResult.result.content)).toEqual(contents);
  for (const view of views) expect(view).not.toHaveProperty("presentation");
});

test("the compactor receives the complete source while unrelated source identities stay untouched", async () => {
  const f = await createControlsEvidenceFixture();
  const content = "evidence row\n".repeat(8_000) + "tail 🧵";
  const small = await addRegisteredResult(f, "short evidence", "An independent summary.");
  const large = await addRegisteredResult(f, content);
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const projectInput = createExecutionResultSourceInputProjection(head, call.callId);

  const stored = buildExecutionCapabilityResultSource(head, large);
  const input = projectInput(stored);
  const agentView = buildExecutionContinuationMessages(head, call).at(-1)!;
  expect(input.sourceRef).toBe(stored.sourceRef);
  expect(input.content).toBe(JSON.stringify(agentView));
  expect(input.sourceFingerprint).toBe(hash(input.content));
  expect(readResultView(JSON.parse(input.content)).adapterResult.result.content).toBe(content);
  // The stored identity is the canonical result, so approval restore and digests still bind to it.
  expect(readResultView(JSON.parse(stored.content)).adapterResult.result.content).toBe(content);

  const untouched = buildExecutionCapabilityResultSource(head, small);
  expect(projectInput(untouched)).toBe(untouched);
});

test.each([true, false])("no artificial result limit is advertised or applied with prompt cache %s", async cached => {
  const f = await createControlsEvidenceFixture(cached ? { modelPolicy: executionPrefixCachePolicy } : {});
  const content = "x".repeat(33_000) + " tail";
  await addRegisteredResult(f, content);
  const head = f.ledger.current();
  const input = buildExecutionAgentInput(f.request, {
    head, call: activeEvidenceCall(head), steeringSnapshot: f.steering.snapshot(),
    includeAcknowledgement: false, includeTitle: false, allowPlanner: true, allowAuditor: true,
  });
  const contract = runtimeCapsule(input.messages, "runtime_execution_decision_contract_v1") as {
    limits: Record<string, unknown>;
  };
  if (cached) expect(contract.limits).not.toHaveProperty("resultBudgetChars");
  expect(JSON.stringify(input.messages)).not.toMatch(/resultBudgetChars|most text one result|runtime_result_window_v1/);
  expect(runtimeCapsule(input.messages, "runtime_retained_result_ranges_v1")).toBeUndefined();
  const result = input.messages.find(({ role }) => role === "tool")!;
  expect(readResultView(result).adapterResult.result.content).toBe(content);
});

test("a decision without offered capabilities keeps its limits unchanged", () => {
  const message = buildExecutionDecisionContractMessage({
    requestId: "request", callId: "call-1", activationCount: 1,
    instructions: {} as never, contract: { capabilities: [] } as never,
    remainingExecutions: 3,
  });
  expect(JSON.parse(message.content).limits).not.toHaveProperty("resultBudgetChars");
});
