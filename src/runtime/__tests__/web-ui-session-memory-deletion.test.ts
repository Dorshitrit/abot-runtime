import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expect, test, vi } from "vitest";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";
import { sendSessionMemories } from "../../web-ui/local-runtime/session-memories.js";
import type { SessionSnapshot } from "../../sessions/types.js";

test("the Web client receives only completed deletion IDs for replies still in this chat", async () => {
  const sessionId = "chat";
  const snapshot: SessionSnapshot = {
    sessionId, title: "Test", messages: [], requests: [], nextCursor: null,
    messageIndex: [
      { id: 1, role: "assistant", requestId: "reply", createdAt: 1 },
      { id: 2, role: "assistant", requestId: "approval", createdAt: 2, kind: "tool_approval_request" },
      { id: 3, role: "user", requestId: "user", createdAt: 3 },
    ],
  };
  const report = {
    items: [], pendingRequestIds: ["reply"], failedRequestIds: [],
    deletedRequestIds: ["reply", "approval", "user", "unrelated"],
  };
  const client = createRuntimeWebClient({
    getConfig: () => ({ backend: "runtime" }), getEnvironmentId: () => "dev", origin: "http://localhost",
    fetchImpl: async () => {
      const response = new ServerResponse(new IncomingMessage(new Socket()));
      const end = vi.spyOn(response, "end");
      await sendSessionMemories(response, {
        sessions: { getSessionSnapshot: async () => snapshot },
        longTermMemory: { getSessionMemoryReport: async () => report },
      }, sessionId);
      expect(response.getHeader("cache-control")).toBe("private, no-store");
      return new Response(String(end.mock.calls[0]?.[0]), { status: response.statusCode });
    },
  });
  const empty = { ok: true, pending: false, items: [], failedRequestIds: [] };
  expect(await client.listSessionMemories({ sessionId })).toEqual({ ...empty, pending: true });
  report.pendingRequestIds = [];
  expect(await client.listSessionMemories({ sessionId })).toEqual({ ...empty, deletedRequestIds: ["reply"] });
  snapshot.messageIndex = [];
  expect(await client.listSessionMemories({ sessionId })).toEqual(empty);
});
