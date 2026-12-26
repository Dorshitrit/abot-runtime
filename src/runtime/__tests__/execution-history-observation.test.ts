import { localNameSearchResult } from "../../capabilities/local-name-search.js";
import { projectLocalNameResult } from "../adapters/registered-tool-normal-invocations/execution/local-name-result.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createInMemorySessionStore } from "../adapters/in-memory-session-store.js";
import { finalizeResponse } from "../orchestration/final-response/finalization.js";
import { normalizeCapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { runRootExecutionKernel } from "../request/root-execution-kernel.js";
import { SUPERVISOR_WORKER_V1_EXECUTION_POLICY } from "../request/role-executor-composition.js";
import { projectExecutionHistoryObservation } from "../steps/execution-agent/history-observation.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { readExecutionToolObservation } from "../../sessions/memory/execution-observation.js";
import { createRequestSessionMemory } from "../context/session-memory/controller.js";
import { createControlsEvidenceFixture, activeEvidenceCall } from "./support/execution-controls-evidence-fixture.js";
import { executionCompactionSteeringFixture, STEERED_FACT, STEERED_RAW } from "./support/execution-compaction-steering-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const toolOnlyFact = "A source-only fact: the archive marker is AMBER-731.";

const legacyInput = { kind: "operation_input", consumerOperationId: "consumer", inputParam: "ticket", value: "  token-0  " };

test.each([false, true])("history keeps ordinary plugin data without legacy inputs or request media (media=%s)", async media => {
  const f = await createControlsEvidenceFixture();
  await f.addResult(toolOnlyFact);
  const base = f.ledger.current();
  const exactResult = {
    kind: "registered_tool_execution_result_v1" as const, authority: "registered_plugin" as const,
    status: "executed" as const, operationInputReferences: [legacyInput],
    result: { tool: "reader", ok: true, content: toolOnlyFact, producedNewInformation: true, data: { ticket: legacyInput.value },
      ...(media ? { media: [{ kind: "tool_image_v1" as const, mimeType: "image/png" as const,
        id: "image-11111111-1111-1111-1111-111111111111", size: 64, width: 1, height: 1, sha256: "1".repeat(64) }] } : {}) },
  };
  const head = { ...base, state: { ...base.state, capabilityExecutions: [
    { ...base.state.capabilityExecutions[0]!, exactResult },
  ] } };
  const content = projectExecutionHistoryObservation(f.request, head, activeEvidenceCall(head))!.observationContent;
  const saved = JSON.parse(content).results[0].adapterResult;
  expect(saved).not.toHaveProperty("operationInputReferences");
  expect(saved.result).not.toHaveProperty("media");
  expect(saved.result.data.ticket).toBe(legacyInput.value);
  expect(exactResult.operationInputReferences).toEqual([legacyInput]);
});

test("discarding legacy receipt metadata cannot make malformed or failed bindings valid", () => {
  const receipt = { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
    result: { tool: "reader", ok: true, content: toolOnlyFact, producedNewInformation: true } };
  const prior = { ...receipt, operationInputReferences: [legacyInput] };
  expect(normalizeCapabilityAdapterResult(prior)).toEqual({ ok: true, value: receipt });
  for (const changes of [
    { operationInputReferences: [] }, { operationInputReferences: [legacyInput, legacyInput] },
    { operationInputReferences: [{ ...legacyInput, extra: "field" }] },
    { operationInputReferences: [{ ...legacyInput, value: "x".repeat(257) }] },
    { operationInputReferences: [{ ...legacyInput, consumerOperationId: "Invalid" }] },
    { result: { ...receipt.result, ok: false } },
  ]) expect(normalizeCapabilityAdapterResult({ ...prior, ...changes }).ok).toBe(false);
});

test("captures settled EA results at the real root completion and saves them with the answer", async () => {
  const f = await createControlsEvidenceFixture();
  await f.addResult(toolOnlyFact);
  f.invoke.mockImplementation(async (input) => ({
    text: input.modelStep === "execution.response" ? "The source was read." : JSON.stringify({
      decision: { action: "respond" },
    }), meta: {},
  }));
  vi.mocked(f.request.modelGatewayClient.invokeRaw).mockResolvedValue({ text: "The source was read.", meta: { status: 200, outputLength: 20, thinkingLength: 0 } });
  const result = await runRootExecutionKernel({ request: f.request, ledger: f.ledger,
    presentation: { acknowledgementPublished: true, titlePublished: true } });
  expect(result.output).toBe("The source was read.");
  expect(result.output).not.toContain(toolOnlyFact);
  expect(result.finalObservation?.observationContent).toContain(toolOnlyFact);
  const store = createInMemorySessionStore();
  await store.appendMessage(f.request.sessionId, "user", "Read the source.", { requestId: f.request.requestId });
  const completed = vi.fn();
  await finalizeResponse({
    sessionId: f.request.sessionId,
    requestId: f.request.requestId,
    agentMode: f.request.agentMode,
    sessionStore: store,
    output: result.output,
    ...result.finalObservation,
    events: { event: vi.fn(), completed, failed: vi.fn(), publish: vi.fn(), runtimeState: vi.fn(),
      token: vi.fn(), legacyToken: vi.fn(), thinkingDelta: vi.fn(), drain: vi.fn(async () => {}), dispose: vi.fn() },
  });
  expect(completed).toHaveBeenCalledExactlyOnceWith(result.output);
  const session = await store.getOrCreateSession(f.request.sessionId);
  const saved = session.messages.at(-1)!;
  expect(saved.content).toBe(result.output);
  expect(readExecutionToolObservation(saved)?.results).toHaveLength(1);
  const memory = createRequestSessionMemory({
    scope: "execution_agent", sessionId: session.id, session, repository: store,
    compactor: { compact: vi.fn(async () => "unused") },
  });
  expect(JSON.stringify(memory.project())).toContain(toolOnlyFact);
});

test("excludes lookup names after a grant disappears without consulting the current catalog", async () => {
  const f = await createControlsEvidenceFixture();
  await f.addResult("Private name");
  const base = f.ledger.current();
  const head = { ...base, state: { ...base.state, capabilityExecutions: base.state.capabilityExecutions.map(execution => ({
    ...execution,
    exactResult: {
      kind: "registered_tool_execution_result_v1" as const, authority: "registered_plugin" as const,
      status: "executed" as const, result: JSON.parse(JSON.stringify(projectLocalNameResult({
        tool: "formerly_available", ...localNameSearchResult(["Private name"], false),
      }))),
    },
  })) } };
  expect(projectExecutionHistoryObservation(f.request, head, activeEvidenceCall(head))).toBeUndefined();
});

test("keeps existing compacted evidence as its single historical representation", async () => {
  const f = await executionCompactionSteeringFixture();
  await f.run();
  const head = f.ledger.current();
  const observation = projectExecutionHistoryObservation(f.request, head, activeEvidenceCall(head));
  expect(observation?.observationContent).toContain(STEERED_FACT);
  expect(observation?.observationContent).not.toContain(STEERED_RAW);
  const saved = JSON.parse(observation!.observationContent).results[0];
  expect(saved.representation).toBe("compacted");
  expect(saved).not.toHaveProperty("adapterResult");
  expect(saved).not.toHaveProperty("assessment");
});

test("captures failed results as failures without changing SUPER or empty EA turns", async () => {
  const f = await createControlsEvidenceFixture();
  expect(projectExecutionHistoryObservation(f.request, f.ledger.current(), activeEvidenceCall(f.ledger.current()))).toBeUndefined();
  await f.addResult("The source returned access denied.", { failed: true });
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const observation = projectExecutionHistoryObservation(f.request, head, call);
  expect(JSON.parse(observation!.observationContent).results[0].outcome).toBe("failed");
  expect(projectExecutionHistoryObservation(
    { ...f.request, executionPolicy: SUPERVISOR_WORKER_V1_EXECUTION_POLICY }, head, call,
  )).toBeUndefined();
});

test.each([
  { summary: undefined, failed: false },
  { summary: "A separate observation summary.", failed: false },
  { summary: `${toolOnlyFact}\n`, failed: false },
  { summary: undefined, failed: true },
])("stores the registered result with its own optional summary: %j", async ({ summary, failed }) => {
  const f = await createControlsEvidenceFixture();
  await f.addResult(toolOnlyFact, { failed });
  const base = f.ledger.current();
  const head = { ...base, state: { ...base.state, capabilityExecutions: base.state.capabilityExecutions.map((execution) => ({
    ...execution,
    exactResult: { kind: "registered_tool_execution_result_v1" as const, authority: "registered_plugin" as const,
      status: "executed" as const, result: { ok: !failed, tool: "fixture", content: toolOnlyFact, ...(summary ? { summary } : {}), producedNewInformation: true } },
  })) } };
  const sourceBefore = buildExecutionCapabilityResultSource(head, head.state.capabilityExecutions[0]!);
  const ledgerBefore = JSON.stringify(head);
  const observation = projectExecutionHistoryObservation(f.request, head, activeEvidenceCall(head))!;
  const savedResult = JSON.parse(observation.observationContent).results[0];
  expect(savedResult.adapterResult).toEqual(head.state.capabilityExecutions[0]!.exactResult);
  expect(savedResult.outcome).toBe(failed ? "failed" : "succeeded");
  expect(savedResult.adapterResult.result.summary).toBe(summary);
  expect(savedResult).not.toHaveProperty("summary");
  expect(savedResult).not.toHaveProperty("assessment");
  expect(savedResult).not.toHaveProperty("content");
  expect(JSON.stringify(head)).toBe(ledgerBefore);
  expect(buildExecutionCapabilityResultSource(head, head.state.capabilityExecutions[0]!)).toEqual(sourceBefore);
  const store = createInMemorySessionStore();
  await store.appendMessage(f.request.sessionId, "user", "Read the source.", { requestId: f.request.requestId });
  await store.appendMessage(f.request.sessionId, "assistant", "The source was read.", {
    requestId: f.request.requestId, ...observation,
  });
  const session = await store.getOrCreateSession(f.request.sessionId);
  const memory = createRequestSessionMemory({ scope: "execution_agent", sessionId: session.id, session, repository: store,
    compactor: { compact: vi.fn(async () => "unused") } });
  const history = JSON.stringify(memory.project().historyMessages);
  expect(history.split(toolOnlyFact)).toHaveLength(summary === `${toolOnlyFact}\n` ? 3 : 2);
  expect(projectExecutionHistoryObservation({ ...f.request, executionPolicy: SUPERVISOR_WORKER_V1_EXECUTION_POLICY },
    head, activeEvidenceCall(head))).toBeUndefined();
});
