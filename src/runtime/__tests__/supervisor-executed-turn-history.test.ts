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
