import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import {
  EXECUTION_TOOL_OBSERVATION_KIND,
  SUPERVISOR_TOOL_OBSERVATION_KIND,
} from "../../sessions/memory/execution-observation.js";
import { snapshotSessionMemorySource } from "../../sessions/memory/source.js";
import { createTurnExecutionReceipt } from "../../sessions/memory/turn-execution-receipt.js";
import type { SessionRecord } from "../../sessions/types.js";
import { createInMemorySessionStore } from "../adapters/in-memory-session-store.js";
import { createRequestSessionMemory } from "../context/session-memory/controller.js";
import { createSessionMemoryAwareCompactionController } from "../context/session-memory/model-step-controller.js";
import { projectRootSessionMemory } from "../context/session-memory/root-projection.js";
import { captureRequestSessionMemory, restoreRequestSessionMemory } from "../context/session-memory/snapshot.js";
import { projectVisibleSupervisorHistoryContent } from "../context/session-memory/visible-execution-history.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { createSuperSessionMemoryCompactor } from "../context/super-compaction/history.js";
import { projectSupervisorDecisionSessionMemory, withSupervisorDecisionHistory } from "../context/supervisor-executed-turn-history.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

const original = "Inventory entry V-342 is in aisle 17.";
const digest = "V-342, aisle 17.";

function observation(summary: string, kind: string = SUPERVISOR_TOOL_OBSERVATION_KIND, requestId = "prior") {
  return JSON.stringify({ kind, requestId, results: [{
    executionId: "capability-execution-1", callId: "call-2", invocationAttempt: 1,
    capabilityId: "fixture.read", outcome: "succeeded", summary,
  }] });
}

function session(observationContent?: string): SessionRecord {
  const createdAt = "2026-10-27T00:00:00.000Z";
  const requestId = "prior";
  const executionReceipt = createTurnExecutionReceipt(requestId, [{ capabilityId: "fixture.read", outcome: "succeeded" }]);
  return {
    id: "current-session", title: "Inventory", createdAt, updatedAt: createdAt,
    lastAgentMode: "reasoning", messageCount: 2, messages: [
      { id: "u", requestId, createdAt, role: "user", content: "Locate the item." },
      { id: "a", requestId, createdAt, role: "assistant", content: "Located.", executionReceipt, observationContent },
    ],
  };
}

function fixture() {
  const prior = session(observation(original));
  return { sessionId: prior.id, session: prior, compactor: createSuperSessionMemoryCompactor(),
    repository: createInMemorySessionStore({ initialSessions: [prior] }) };
}

test("only a bound SUPER observation changes conversation checkpoint coverage", () => {
  const plain = snapshotSessionMemorySource(session());
  const prior = session(observation(original));
  const changed = session(observation("The item moved."));
  expect(snapshotSessionMemorySource(prior).sourceRevision).not.toBe(snapshotSessionMemorySource(changed).sourceRevision);
  expect(snapshotSessionMemorySource(prior, "execution_agent").sourceRevision)
    .toBe(snapshotSessionMemorySource(session(), "execution_agent").sourceRevision);
  for (const other of ["legacy text", observation(original, EXECUTION_TOOL_OBSERVATION_KIND),
    observation(original, SUPERVISOR_TOOL_OBSERVATION_KIND, "another")]) {
    expect(snapshotSessionMemorySource(session(other)).messageReferences).toEqual(plain.messageReferences);
  }
});

test.each(["missing", "mismatched"])("a %s turn receipt cannot introduce hidden evidence through compaction", state => {
  const prior = session(observation(original));
  const reply = prior.messages[1]!;
  if (state === "missing") delete reply.executionReceipt;
  else reply.executionReceipt = { ...reply.executionReceipt!, requestId: "other" };
  expect(projectVisibleSupervisorHistoryContent(reply)).toBe(reply.content);
  expect(snapshotSessionMemorySource(prior).sourceRevision).toBe(snapshotSessionMemorySource(session()).sourceRevision);
});

test("restored evidence belongs to Supervisor decisions and rejects edited snapshot bytes", () => {
  const options = fixture();
  const snapshot = JSON.parse(JSON.stringify(captureRequestSessionMemory(createRequestSessionMemory(options))));
  const sessionMemory = restoreRequestSessionMemory(snapshot, options);
  const request = { historyMessages: [], sessionMemory };
  const decision = projectSupervisorDecisionSessionMemory(request);
  expect(decision.historyMessages[1]!.content.split(original)).toHaveLength(2);
  expect(projectRootSessionMemory(request).historyMessages[1]!.content).toBe("Located.");
  snapshot.source.historyMessages[1].observationContent = observation("Changed.");
  snapshot.source.turns[0].assistant.observationContent = observation("Changed.");
  expect(() => restoreRequestSessionMemory(snapshot, options)).toThrow("session_memory_snapshot_source_invalid");
});

test("automatic overflow folds a recent Supervisor observation once and reloads only the summary", async () => {
  const options = fixture();
  const memory = createRequestSessionMemory(options);
  const sessionMemory = withSupervisorDecisionHistory(memory)!;
  const supplied: string[] = [];
  const base = createCompactionRequest({ requestId: "current", prompt: "Where was it?",
    invoke: async ({ messages, modelStep }) => {
      const user = (messages as readonly ChatMessage[]).find(message => message.role === "user")!;
      const { baseCapsule } = JSON.parse(user.content);
      expect(baseCapsule.authority).toBe("prior_conversation");
      supplied.push(baseCapsule.sourceSlice.content);
      return { text: modelStep === "super.compact.coverage" ? "One settled turn." : digest, meta: {} };
    },
  });
  const request = deriveTestRequestExecutionScope(base, {
    ...projectSuperCompactionConfiguration(base, base.executionPolicy.authority), sessionMemory,
  });
  const controller = createSessionMemoryAwareCompactionController(request, {
    project: messages => [...messages], getStages: () => [],
  });
  const input = projectSupervisorDecisionSessionMemory({ historyMessages: [], sessionMemory: memory });
  const current = { role: "user" as const, content: request.prompt };
  const messages = [...input.historyMessages.map(({ role, content }) => ({ role, content })), current];
  expect(sessionMemory.project().compactableTurnCount).toBe(0);
  const stage = controller.getStages().find(item => item.compactionScope === "session_history")!;
  const result = await stage.prepare(controller.project(messages));
  if (result.kind !== "prepared") throw new Error("missing_history_replacement");
  expect(supplied.length).toBeGreaterThan(0);
  for (const source of supplied) expect(source.split(original)).toHaveLength(2);
  expect(result.preparation.messages).toEqual([
    { role: "system", content: expect.stringContaining(digest) }, current,
  ]);
  expect(JSON.stringify(result.preparation.messages)).not.toContain(original);
  expect(sessionMemory.project().historyMessages).toHaveLength(2);
  await result.preparation.commit();
  expect(controller.project(messages)).toEqual(result.preparation.messages);
  const stored = (await options.repository.getSessionById(options.sessionId))!;
  expect(stored.executionSessionMemoryCheckpoint).toBeUndefined();
  const reloaded = createRequestSessionMemory({ ...options, session: stored });
  const after = projectSupervisorDecisionSessionMemory({ historyMessages: [], sessionMemory: reloaded });
  expect(after.historyMessages).toEqual([]);
  expect(after.priorConversationMessages).toEqual(result.preparation.messages.slice(0, 1));
  const edited = session(observation("Item moved."));
  edited.sessionMemoryCheckpoint = stored.sessionMemoryCheckpoint;
  expect(createRequestSessionMemory({ ...options, session: edited }).project().checkpointRevision).toBe(0);
});
