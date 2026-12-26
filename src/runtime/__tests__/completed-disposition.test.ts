import type WebSocket from "ws";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SessionService } from "../../sessions/session-service.js";
import { getRequestFinalState, toClientReplayEvent, toSnapshotMessage } from "../../sessions/record/projection.js";
import type { SessionMessage, SessionRequestRecord } from "../../sessions/types.js";
import { publishCompletedOutput } from "../../shared/completion-disposition.js";
import { createRuntimeEventBus } from "../events/runtime-emitter.js";
import { finalizeResponse } from "../orchestration/final-response/finalization.js";
import { handleRunRequestWithOutcome } from "../request/handler.js";
import type { RequestCompletionDisposition } from "../request/result.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { createFailureHarness } from "./support/super-handler-failure-fixture.js";
import { disposeCompositionFixtures } from "./support/runtime-composition-fixture.js";

const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../request/runner.js", () => ({ runRequestRunner: mocks.run }));

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  vi.restoreAllMocks();
  mocks.run.mockReset();
  await disposeCompositionFixtures();
  resetDebugLoggerConfig();
});

const cases = [false, true].flatMap((durable) =>
  ([
    { disposition: undefined }, { disposition: "responded" }, { disposition: "blocked" },
    { disposition: "responded", outputStopReason: "max_output_tokens" },
    { disposition: "blocked", outputStopReason: "max_output_tokens" },
  ] as const).map((metadata) => ({ durable, outputStopReason: undefined, ...metadata })),
);

test.each(cases)(
  "handler delivers disposition=$disposition outputStopReason=$outputStopReason with durable=$durable",
  async ({ durable, disposition, outputStopReason }) => {
    const h = await createFailureHarness();
    const sessions = new SessionService({
      sessionsDir: h.runtimeConfig.paths.sessionsDir,
    });
    const result = {
      output: outputStopReason ? "  First part\n" : "The requested action could not be performed.",
      outputTextMode: "exact",
      outputStopReason,
      ...(disposition ? { disposition } : {}),
    };
    mocks.run.mockImplementation(async (_request, options) =>
      options?.durableApproval ? { kind: "completed", result } : result,
    );
    const invoke = vi.fn(async () => {
      throw new Error("model_call_not_expected");
    });
    const outcome = await handleRunRequestWithOutcome(
      {
        send: (raw: string) => h.events.push(JSON.parse(raw)),
      } as unknown as WebSocket,
      {
        type: "run_request",
        requestId: "completion-request",
        sessionId: "completion-session",
        input: "Perform the requested action.",
        agentMode: "reasoning",
        modelPreference: { profileId: "invalid-output-test", scope: "all" },
      },
      {
        runtimeConfig: h.runtimeConfig,
        sessionStore: sessions,
        modelGatewayClient: { invoke, invokeRaw: vi.fn() },
        ...(durable
          ? {
              durableApprovals: true,
              approvalExecution: {
                activation: { activationId: "activation", ownerEpoch: "owner" },
              },
            }
          : {}),
      },
    );
    expect(outcome).toEqual({
      kind: "completed",
      disposition: disposition ?? "responded",
    });
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
    const live = h.events.filter((event) => event.type === "completed");
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ output: result.output });
    expectDisplayDisposition(live[0], disposition);
    expect(h.events.some((event) => event.type === "failed")).toBe(false);

    // Reopen disk storage so the assertion covers serialization as well as live events.
    const reopened = new SessionService({
      sessionsDir: h.runtimeConfig.paths.sessionsDir,
    });
    const replay = await reopened.getRequestReplayById("completion-request");
    const completed = replay!.events.filter(
      (event) => event.type === "completed",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ output: result.output });
    expectDisplayDisposition(completed[0], disposition);
    expect(replay!.finalState).toMatchObject({
      status: "completed",
      output: result.output,
    });
    expectDisplayDisposition(replay!.finalState!, disposition);
    if (durable) expect(replay!.lifecycle?.status).toBe("completed");
    const stored = await reopened.getSessionById("completion-session");
    const assistant = stored!.messages.filter(
      (message) => message.role === "assistant",
    );
    expect(assistant).toHaveLength(1);
    expect(assistant[0].content).toBe(result.output);
    expect(assistant[0]).not.toHaveProperty("disposition");
    const snapshot = await reopened.getSessionSnapshot("completion-session", { includeRequests: false });
    const bubble = snapshot!.messages.find((message) => message.role === "assistant");
    expect(bubble!.text).toBe(result.output);
    for (const item of [live[0], completed[0], replay!.finalState, assistant[0], bubble]) {
      if (outputStopReason && disposition !== "blocked")
        expect(item).toHaveProperty("outputStopReason", outputStopReason);
      else
        expect(item).not.toHaveProperty("outputStopReason");
    }
  },
);

test.each([undefined, "responded", "blocked"] as const)(
  "legacy sinks retain one-argument calls except explicit blocked: %s",
  (disposition) => {
    const completed = vi.fn();
    publishCompletedOutput({ completed }, "Response", disposition);
    expect(completed.mock.calls).toEqual([
      disposition === "blocked" ? ["Response", "blocked"] : ["Response"],
    ]);
  },
);

function expectDisplayDisposition(
  value: object,
  disposition: RequestCompletionDisposition | undefined,
): void {
  if (disposition === "blocked")
    expect(value).toHaveProperty("disposition", "blocked");
  else expect(value).not.toHaveProperty("disposition");
}

test("unknown persisted reasons are ignored by replay, final state, and chat history", () => {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const message = {
    id: "msg-1", role: "assistant", content: "Answer", createdAt: timestamp, outputStopReason: "unknown",
  } as unknown as SessionMessage;
  const event = {
    seqNo: 1, type: "completed", requestId: "request", timestamp,
    payload: { output: message.content, outputStopReason: "unknown" },
  };
  const request: SessionRequestRecord = {
    requestId: "request", sessionId: "chat", status: "completed", createdAt: timestamp, updatedAt: timestamp,
    lastSeqNo: 1, events: [event],
  };
  expect(toClientReplayEvent(event)).not.toHaveProperty("outputStopReason");
  expect(getRequestFinalState(request)).not.toHaveProperty("outputStopReason");
  expect(toSnapshotMessage("chat", message, [request])).not.toHaveProperty("outputStopReason");
});

const reference = { start: 4, end: 8, sessionId: "prior", messageId: "msg-3", requestId: "source", createdAt: 1234 };

test.each(["memory", "disk"])("inline chat references survive live delivery, replay and %s storage", async mode => {
  const h = await createFailureHarness();
  const sessionsDir = h.runtimeConfig.paths.sessionsDir;
  const sessionStore = mode === "memory" ? h.sessionStore : new SessionService({ sessionsDir });
  const sessionId = "current";
  const requestId = "answer";
  const output = "See Trip for details.";
  const sessionReferences = [reference];
  await sessionStore.appendMessage(sessionId, "user", output, { requestId, sessionReferences });
  await sessionStore.startRequestStream(sessionId, requestId);
  const events = createRuntimeEventBus({
    requestId,
    ws: { send: (raw: string) => h.events.push(JSON.parse(raw)) } as unknown as WebSocket,
    persist: payload => sessionStore.appendRequestEvent(sessionId, requestId, payload),
  });
  await finalizeResponse({
    sessionId, requestId, sessionStore, events, agentMode: "reasoning", output, sessionReferences,
  });
  await events.drain();
  const reopened = mode === "memory" ? sessionStore : new SessionService({ sessionsDir });
  const replay = await reopened.getRequestReplayById(requestId);
  const snapshot = await reopened.getSessionSnapshot(sessionId, { includeRequests: false });
  const completed = { output, sessionReferences };
  expect(h.events.find(item => item.type === "completed")).toMatchObject(completed);
  expect(replay?.events.at(-1)).toMatchObject(completed);
  expect(replay?.finalState).toMatchObject(completed);
  expect(snapshot?.messages[0]).not.toHaveProperty("sessionReferences");
  expect(snapshot?.messages[1]).toMatchObject({ role: "assistant", text: output, sessionReferences });
});

test("replay and history omit invalid reference spans and out-of-band event references", () => {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const event = {
    seqNo: 1, type: "completed", requestId: "request", timestamp,
    payload: { output: "Short", sessionReferences: [reference] },
  };
  const request: SessionRequestRecord = {
    requestId: "request", sessionId: "chat", status: "completed", createdAt: timestamp, updatedAt: timestamp,
    lastSeqNo: 1, events: [event],
  };
  expect(toClientReplayEvent(event)).not.toHaveProperty("sessionReferences");
  expect(getRequestFinalState(request)).not.toHaveProperty("sessionReferences");
  expect(toSnapshotMessage("chat", {
    id: "msg-1", role: "assistant", content: event.payload.output, createdAt: timestamp, sessionReferences: [reference],
  }, [request])).not.toHaveProperty("sessionReferences");
  event.payload.output = "See Trip";
  expect(toClientReplayEvent({ ...event, type: "event" })).not.toHaveProperty("sessionReferences");
});
