import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { isInvocationContextMessage } from "../../model-gateway/protocol/invocation-context.js";
import { chatAttachmentContext, effectiveAttachmentContext, type ChatFile } from "../attachments/catalog.js";
import { chatAttachmentsContract } from "../capabilities/chat-attachments/tool-contract.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { WorkerCapabilityDescriptor } from "../orchestration/worker-capabilities/index.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { buildExecutionAgentResponseInput } from "../steps/execution-agent/response-input.js";
import { buildSupervisorDecisionInput } from "../steps/supervisor-decision/input.js";
import { buildSupervisorMemoryAuthoringInput, buildSupervisorResponseInput } from "../steps/supervisor-response/input.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { executionPrefixCachePolicy } from "./support/execution-prefix-cache-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { supervisorFormatName } from "./support/supervisor-model-phases.js";
import { createProcedureOrchestrationFixture, procedureMessages, runProcedureEntry } from "./support/supervisor-procedure-orchestration-fixture.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const prompt = "  Summarize the document.\nKeep every heading.  ";

function file(id: string, turnsAgo: number): ChatFile {
  return {
    reference: { id, kind: "file", mimeType: "text/plain", name: "report.txt", storageRef: "private/" + id },
    messageId: "turn-" + turnsAgo, current: turnsAgo === 0, turnsAgo, createdAt: "2026-12-26T00:00:00Z",
  };
}

const files = [file("this-file", 0), file("previous-file", 1), file("other-file", 2)];
const attachmentContext = chatAttachmentContext(files, true)!;

test("a filtered or full catalog withholds earlier references and read guidance", () => {
  const earlier = chatAttachmentContext(files.slice(1), true)!;
  expect(effectiveAttachmentContext(earlier, [])).toBeUndefined();
  const context = effectiveAttachmentContext(attachmentContext, [{ operationId: "read_attachment", pluginName: "other" }]);
  expect(JSON.parse(context!)).toMatchObject({
    current: [{ id: "this-file" }], earlier: [], omittedEarlier: 0, purpose: expect.stringContaining("unavailable"),
  });
  expect(effectiveAttachmentContext(attachmentContext, [{ operationId: "read_attachment" }])).toBe(attachmentContext);
});

function indexes(messages: readonly ChatMessage[]) {
  return messages.filter(({ content }) => {
    try { return JSON.parse(content).kind === "chat_attachments"; } catch { return false; }
  });
}

function reference(messages: readonly ChatMessage[]) {
  const all = indexes(messages);
  expect(all).toHaveLength(1);
  const message = all[0]!;
  expect(message.role).toBe("system");
  expect(isInvocationContextMessage(message)).toBe(true);
  expect(message.content).not.toContain("private/");
  return JSON.parse(message.content);
}

function assertRoot(messages: readonly ChatMessage[], answer = false) {
  expect(messages.filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
  const index = reference(messages);
  expect(index.current).toMatchObject([{ id: "this-file" }]);
  if (answer) {
    expect(index.earlier).toEqual([]);
    expect(index.omittedEarlier).toBe(2);
    return;
  }
  expect(index).toEqual(JSON.parse(attachmentContext));
}

test.each([false, true])("EA keeps the exact turn and budgets one attachment reference, stable prefix %s", async stable => {
  const f = await createControlsEvidenceFixture({ prompt, ...(stable ? { modelPolicy: executionPrefixCachePolicy } : {}) });
  await f.addResult("One exact tool result");
  const head = f.ledger.current();
  const options = {
    head, call: activeEvidenceCall(head), steeringSnapshot: f.steering.snapshot(),
    includeAcknowledgement: false, includeTitle: false, allowPlanner: false, allowAuditor: false,
  };
  const request = deriveTestRequestExecutionScope(f.request, { attachmentContext });
  const baseline = buildExecutionAgentInput(f.request, options);
  const decision = buildExecutionAgentInput(request, options);
  expect(decision.stableDecisionWire === true).toBe(stable);
  assertRoot(decision.messages);
  assertRoot(buildExecutionAgentResponseInput(request, options).messages, true);
  const [index] = indexes(decision.messages);
  expect(decision.messages.filter(message => message !== index)).toEqual(baseline.messages);
  expect(decision.context.budget.parts.referenceInputTokens).toBeGreaterThan(baseline.context.budget.parts.referenceInputTokens);
  expect(decision.context.budget.parts.currentPromptInputTokens).toBe(baseline.context.budget.parts.currentPromptInputTokens);
  expect(decision.context.selectedHistoryMessageIds).toEqual(baseline.context.selectedHistoryMessageIds);
});

test("SUPER fused gate, delegation and routing keep one file reference outside the active request and memory", async () => {
  const f = createProcedureOrchestrationFixture(input => supervisorFormatName(input) === "supervisor_fused_entry"
    ? { requiresProcedure: true } : { action: "respond", responseRecommendation: "Ask which section to summarize." });
  const request = deriveTestRequestExecutionScope(f.request, { prompt, attachmentContext });
  await runProcedureEntry(request);
  expect(f.invoke.mock.calls.map(([input]) => supervisorFormatName(input))).toEqual(["supervisor_fused_entry", "supervisor_fused_routing"]);
  for (const [input] of f.invoke.mock.calls) assertRoot(procedureMessages(input));
  const options = {
    toolResults: { sourceRevision: 0, results: [] },
    call: { callId: "root", rootCallId: "root", parentCallId: null, depth: 0, invocationAttempt: 1 },
  };
  assertRoot(buildSupervisorDecisionInput(request, options).context.messages);
  assertRoot(buildSupervisorResponseInput(request, options).context.messages, true);
  expect(indexes(buildSupervisorMemoryAuthoringInput(request, options).context.messages)).toEqual([]);
  expect(request.historyMessages).toEqual(f.request.historyMessages);
});

const operation = chatAttachmentsContract.operations[0];
const reader: WorkerCapabilityDescriptor = {
  capabilityId: operation.operationId, summary: operation.summary, effect: "observation", catalogGroups: ["read"],
  controls: operation.input, selectionControlIds: operation.selectionControlIds,
};

async function worker(capabilities: readonly WorkerCapabilityDescriptor[], context = attachmentContext) {
  const f = await createWorkerControlsFixture(capabilities, undefined, 32_000);
  const { binding } = await f.openWorker();
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const options = {
    call, requestToolResults: projectRequestToolResults({
      ledger: f.ledger, head, callId: call.callId, modelStep: "worker.decision",
    }),
    capabilitySource: { head, ledger: f.ledger, binding },
  };
  const request = deriveTestRequestExecutionScope(f.request, { attachmentContext: context });
  return { request, options, invoke: f.invoke };
}

test("SUPER selection sees current IDs only and controls preserve the selected ID without the catalog", async () => {
  const f = await worker([reader, STAGED_CAPABILITY]);
  f.invoke.mockImplementationOnce(async input => workerFusedReply(input, {
    action: "invoke_capability", capabilityId: reader.capabilityId, intent: "Inspect the file.",
    operationObjective: "Read the requested passage.", selectionControls: { id: "this-file" },
  })).mockResolvedValueOnce({ text: JSON.stringify({ decision: { action: "invoke_capability", controls: {} } }), meta: {} });
  const decision = await runWorkerDecision(f.request, f.options);
  expect(decision).toMatchObject({ action: "invoke_capability", controls: { id: "this-file" } });
  const [selection, controls] = f.invoke.mock.calls.map(([input]) => procedureMessages(input));
  expect(reference(selection)).toMatchObject({ current: [{ id: "this-file" }], earlier: [], omittedEarlier: 2 });
  expect(indexes(controls)).toEqual([]);
  expect(JSON.stringify(controls)).toContain("this-file");
});

test("a rejected operation can reselect the reader with the original file reference", async () => {
  const f = await worker([reader, STAGED_CAPABILITY]);
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  f.invoke.mockImplementationOnce(async input => workerFusedReply(input, {
    action: "invoke_capability", capabilityId: STAGED_CAPABILITY.capabilityId,
    intent: "Inspect the source.", operationObjective: "Find the requested passage.",
  })).mockResolvedValueOnce(reply({ action: "return_failure", reason: "This source does not read documents." }))
    .mockResolvedValueOnce(reply({
      action: "invoke_capability", capabilityId: reader.capabilityId, intent: "Inspect the file.",
      operationObjective: "Read the requested passage.", selectionControls: { id: "this-file" },
    })).mockResolvedValueOnce(reply({ action: "invoke_capability", controls: {} }));
  const decision = await runWorkerDecision(f.request, f.options);
  expect(decision).toMatchObject({ capabilityId: reader.capabilityId, controls: { id: "this-file" } });
  const [first, rejected, reopened, controls] = f.invoke.mock.calls.map(([input]) => procedureMessages(input));
  expect(reference(reopened)).toEqual(reference(first));
  expect(indexes(rejected)).toEqual([]);
  expect(indexes(controls)).toEqual([]);
});

test("a follow-up exposes one earlier turn to a reader, and no file names to another read operation", async () => {
  const earlier = chatAttachmentContext(files.slice(1), true)!;
  const f = await worker([reader], earlier);
  const input = buildWorkerDecisionInput(f.request, f.options);
  expect(reference(input.sharedContextMessages)).toMatchObject({
    current: [], earlier: [{ id: "previous-file", turnsAgo: 1 }], omittedEarlier: 1,
  });
  const unrelated = await worker([STAGED_CAPABILITY], earlier);
  expect(indexes(buildWorkerDecisionInput(unrelated.request, unrelated.options).sharedContextMessages)).toEqual([]);
});

test("a Worker result author receives no attachment selection catalog", async () => {
  const f = await worker([reader]);
  f.invoke.mockImplementationOnce(async input => workerFusedReply(input, { action: "return_result" }))
    .mockResolvedValueOnce({ text: "No observation was made.", meta: {} });
  await runWorkerDecision(f.request, f.options);
  expect(f.invoke.mock.calls[1]![0].modelStep).toBe("worker.result");
  expect(indexes(procedureMessages(f.invoke.mock.calls[1]![0]))).toEqual([]);
});
