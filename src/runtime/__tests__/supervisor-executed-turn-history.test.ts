import { afterEach, beforeEach, expect, test } from "vitest";
import { createTurnExecutionReceipt } from "../../sessions/memory/turn-execution-receipt.js";
import { snapshotSessionMemorySource } from "../../sessions/memory/source.js";
import type { SessionMessage, SessionRecord } from "../../sessions/types.js";
import type { RequestSessionMemory } from "../context/session-memory/contracts.js";
import { projectSessionMemoryMessages } from "../context/session-memory/projection.js";
import { selectSessionMemoryProjection } from "../context/session-memory/selection.js";
import { projectSupervisorDecisionSessionMemory, withSupervisorDecisionHistory } from "../context/supervisor-executed-turn-history.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { RoleCallLedgerHead } from "../orchestration/role-calls/index.js";
import { projectTurnExecutionReceipt } from "../request/turn-execution-receipt.js";
import { snapshotRequestHistory } from "../session/request-history.js";
import { buildSupervisorProcedureGateInput } from "../steps/supervisor-decision/procedure-gate.js";
import { buildSupervisorDelegationInput } from "../steps/supervisor-decision/delegation-input.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { projectRequestSource } from "../context/request-source.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { createProcedureOrchestrationFixture } from "./support/supervisor-procedure-orchestration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const createdAt = "2026-12-07T08:00:00Z";
const receipt = createTurnExecutionReceipt("prior", [{ capabilityId: "execute_command", outcome: "succeeded" }])!;
const priorUser: SessionMessage = { id: "u1", role: "user", content: "Count the lines.", createdAt, requestId: "prior" };
const priorReply: SessionMessage = {
  id: "a1", role: "assistant", content: "31 lines.", createdAt, requestId: "prior", grounding: "conversation", executionReceipt: receipt,
};
const session = (reply: SessionMessage) => ({ messages: [priorUser, reply] }) as SessionRecord;

function gateMessages(reply: SessionMessage) {
  const f = createProcedureOrchestrationFixture(() => ({ requiresProcedure: true }));
  const request = deriveTestRequestExecutionScope(f.request, { historyMessages: snapshotRequestHistory(session(reply)) });
  const historyBefore = JSON.stringify(request.historyMessages);
  const input = buildSupervisorProcedureGateInput(request, {
    diagnostic: { requestId: request.requestId, modelStep: "supervisor.decision" },
  });
  expect(JSON.stringify(request.historyMessages)).toBe(historyBefore);
  return { prompt: request.prompt, conversation: input.context.messages.filter(({ role }) => role !== "system") };
}

test("the gate sees that the preceding reply followed capability execution", () => {
  const { prompt, conversation } = gateMessages(priorReply);
  expect(conversation.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
  expect(conversation[0]!.content).toBe(priorUser.content);
  expect(conversation[2]!.content).toBe(prompt);
  expect(JSON.parse(conversation[1]!.content)).toMatchObject({
    authority: "prior_conversation",
    requestId: "prior",
    assistantResponse: priorReply.content,
    executedCapabilities: [{ capabilityId: "execute_command", succeeded: 1, failed: 0 }],
  });
});

test.each([
  { name: "no receipt", reply: { ...priorReply, executionReceipt: undefined } },
  { name: "a receipt of another request", reply: { ...priorReply, executionReceipt: { ...receipt, requestId: "other" } } },
])("a preceding reply with $name reaches the gate as its original text", ({ reply }) => {
  expect(gateMessages(reply).conversation[1]).toEqual({ role: "assistant", content: priorReply.content });
});

test("only Supervisor history is rewritten: request history keeps the original text for other roles", () => {
  const [, reply] = snapshotRequestHistory(session(priorReply));
  expect(reply).toMatchObject({ content: priorReply.content, executionReceipt: receipt });
});

const historicalResult = {
  executionId: "capability-execution-1", callId: "call-2", invocationAttempt: 1,
  capabilityId: "execute_command", outcome: "succeeded", summary: "Stored in records/archive.txt",
};

function followUp(observationContent: string) {
  const previous = session({ ...priorReply, observationContent });
  const source = snapshotSessionMemorySource(previous);
  const f = createProcedureOrchestrationFixture(() => ({ requiresProcedure: true }));
  const request = deriveTestRequestExecutionScope(f.request, {
    historyMessages: snapshotRequestHistory(previous),
    sessionMemory: {
      snapshot: () => ({ kind: "request_session_memory_v1", source, persistedCheckpointRevision: 0 }),
      project: () => selectSessionMemoryProjection({ sessionId: "session", source }),
      prepare: async () => { throw new Error("unexpected_compaction"); },
    },
  });
  const gate = buildSupervisorProcedureGateInput(request, {
    diagnostic: { requestId: request.requestId, modelStep: "supervisor.decision" },
  });
  const delegation = buildSupervisorDelegationInput(request, { toolResults: { sourceRevision: 0, results: [] } });
  return { request, gate, delegation };
}

test("the Supervisor receives past evidence once without adding it to the child's conversation or current results", () => {
  const { request, gate, delegation } = followUp(JSON.stringify({
    kind: "runtime_supervisor_tool_observation_v1", requestId: "prior", results: [historicalResult],
  }));
  for (const { context } of [gate, delegation]) {
    const history = context.messages.filter(({ role }) => role === "assistant");
    expect(history).toHaveLength(1);
    expect(JSON.parse(history[0]!.content)).toMatchObject({
      authority: "prior_conversation", requestId: "prior", assistantResponse: priorReply.content,
      toolObservation: { results: [historicalResult] },
    });
    expect(JSON.stringify(context.messages).split(historicalResult.summary)).toHaveLength(2);
    expect(context.messages.at(-1)).toMatchObject({ role: "user", content: request.prompt });
  }
  const childSource = projectRequestSource({ ...request, modelStep: "worker.decision", callId: "call-2" });
  expect(childSource.precedingTurn?.assistant.content).toBe(priorReply.content);
  expect(JSON.stringify(childSource)).not.toContain(historicalResult.summary);
});

test("Worker receives the selected target in its objective without inheriting the other history", () => {
  const { request } = followUp(JSON.stringify({
    kind: "runtime_supervisor_tool_observation_v1", requestId: "prior",
    results: [historicalResult, { ...historicalResult, executionId: "second", summary: "A separate observation." }],
  }));
  const objective = "Update records/archive.txt.";
  const { context } = buildWorkerDecisionInput(request, {
    call: {
      callId: "call-2", parentCallId: "call-1", roleId: "worker", depth: 1, objective,
      dependencyResultRefs: [], status: "active", childCallIds: [], activationCount: 1, resultRef: null,
    },
    requestToolResults: { sourceRevision: 0, results: [] },
  });
  const input = JSON.stringify(context.messages);
  expect(input).toContain(objective);
  expect(input).not.toContain(historicalResult.summary);
  expect(input).not.toContain("A separate observation.");
});

test("a Supervisor receipt retains durable references and drops request-local handles", () => {
  const page = { table: "Lists", start: 64 };
  const references = [{ kind: "tool_target", target: JSON.stringify({ ...page, row: "r12345678" }) }];
  const { delegation } = followUp(JSON.stringify({
    kind: "runtime_supervisor_tool_observation_v1", requestId: "prior",
    results: [{ ...historicalResult, capabilityId: "read_tables", references, summary: "The second page." }],
  }));
  const reply = delegation.context.messages.find(message => message.role === "assistant")!;
  expect(JSON.parse(reply.content).toolObservation.results[0]).toMatchObject({
    summary: "The second page.", references: [{ kind: "tool_target", target: JSON.stringify(page) }],
  });
});

test.each([
  ["other policy", "runtime_execution_tool_observation_v1", "prior", historicalResult],
  ["other request", "runtime_supervisor_tool_observation_v1", "unrelated", historicalResult],
  ["private result", "runtime_supervisor_tool_observation_v1", "prior", { ...historicalResult, adapterResult: {} }],
] as const)("the Supervisor falls back to counts for %s", (_, kind, requestId, result) => {
  const { delegation } = followUp(JSON.stringify({ kind, requestId, results: [result] }));
  const reply = delegation.context.messages.find(message => message.role === "assistant")!;
  expect(JSON.parse(reply.content).executedCapabilities).toEqual(receipt.capabilities);
  expect(reply.content).not.toContain(historicalResult.summary);
});

const rootHistory = (reply: SessionMessage, scope?: "execution_agent") => selectSessionMemoryProjection({
  sessionId: "session", source: snapshotSessionMemorySource(session(reply), scope),
}).historyMessages;

test("root session history keeps the original reply and carries the receipt as data", () => {
  const [user, reply] = rootHistory(priorReply);
  expect(user!.content).toBe(priorUser.content);
  expect(reply).toMatchObject({ content: priorReply.content, executionReceipt: receipt });
  expect(rootHistory(priorReply, "execution_agent")[1]!.content).toBe(priorReply.content);
  expect(rootHistory(priorReply, "execution_agent")[1]).not.toHaveProperty("executionReceipt");
  expect(rootHistory({ ...priorReply, executionReceipt: undefined })[1]).not.toHaveProperty("executionReceipt");
});

test("only the Supervisor decision view of session memory shows the receipt", async () => {
  const projection = selectSessionMemoryProjection({ sessionId: "session", source: snapshotSessionMemorySource(session(priorReply)) });
  const memory: RequestSessionMemory = {
    project: () => projection,
    prepare: async () => ({ checkpoint: {} as never, coveredTurnCount: 1, projection, commit: async () => {} }),
  };
  const decision = withSupervisorDecisionHistory(memory)!;
  const views = [
    projectSupervisorDecisionSessionMemory({ historyMessages: [], sessionMemory: memory }).historyMessages,
    decision.project().historyMessages,
    (await decision.prepare({} as never)).projection.historyMessages,
  ];
  for (const [user, reply] of views) {
    expect(user!.content).toBe(priorUser.content);
    expect(JSON.parse(reply!.content)).toMatchObject({ assistantResponse: priorReply.content, requestId: "prior" });
    expect(reply).not.toHaveProperty("executionReceipt");
  }
  expect(projectSessionMemoryMessages(projection)[1]).toEqual({ role: "assistant", content: priorReply.content });
  expect(withSupervisorDecisionHistory(undefined)).toBeUndefined();
});

test("the receipt does not change session memory fingerprints", () => {
  const marked = snapshotSessionMemorySource(session(priorReply));
  const unmarked = snapshotSessionMemorySource(session({ ...priorReply, executionReceipt: undefined }));
  expect(marked.sourceRevision).toBe(unmarked.sourceRevision);
});

test("a request records a receipt for settled capabilities unless Execution Agent history already owns them", () => {
  const head = { state: { requestId: "request", capabilityExecutions: [
    { capabilityId: "execute_command", status: "settled", outcome: "succeeded" },
    { capabilityId: "execute_command", status: "running", outcome: null },
    { capabilityId: "write_complete_file", status: "settled", outcome: "failed" },
  ] } } as unknown as RoleCallLedgerHead;
  const policy = (id: string) => ({ requestId: "request", executionPolicy: { authority: { id } } }) as never;
  expect(projectTurnExecutionReceipt(policy("supervisor-worker-v1"), head)).toMatchObject({
    requestId: "request",
    capabilities: [
      { capabilityId: "execute_command", succeeded: 1, failed: 0 },
      { capabilityId: "write_complete_file", succeeded: 0, failed: 1 },
    ],
  });
  expect(projectTurnExecutionReceipt(policy("execution-agent-v1"), head)).toBeUndefined();
  const idle = { state: { requestId: "request", capabilityExecutions: [] } } as unknown as RoleCallLedgerHead;
  expect(projectTurnExecutionReceipt(policy("supervisor-worker-v1"), idle)).toBeUndefined();
});
