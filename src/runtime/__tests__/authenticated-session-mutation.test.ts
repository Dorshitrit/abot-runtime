import { expect, test, vi } from "vitest";
import type WebSocket from "ws";
import type { SessionStore } from "../ports.js";
import { handleAuthenticatedSessionMutation } from "../../bridge/authenticated-session-mutation.js";

test.each(["session.delete.request", "session.messages.clear.request", "session.message.delete.request"])(
  "%s refuses an active or uncertain canonical session before deleting", async type => {
    const send = vi.fn();
    const remove = vi.fn();
    const snapshot = vi.fn().mockResolvedValue({ nextCursor: null, requests: [{ sessionId: "s", status: "awaiting_approval" }] });
    const store = { getSessionSnapshot: snapshot, deleteSessionWithStats: remove,
      clearSessionMessages: remove, deleteMessageWithStats: remove } as unknown as SessionStore;
    const message = { type, sessionId: "s", messageId: "m", correlationId: "c" };
    expect(await handleAuthenticatedSessionMutation({ send } as unknown as WebSocket, message, store)).toBe(true);
    expect(JSON.parse(send.mock.calls[0]![0])).toMatchObject({ ok: false, error: "session_busy", correlationId: "c" });
    snapshot.mockResolvedValue({ nextCursor: "partial", requests: [] });
    await handleAuthenticatedSessionMutation({ send } as unknown as WebSocket, message, store);
    expect(JSON.parse(send.mock.calls[1]![0])).toMatchObject({ ok: false, error: "session_state_unavailable" });
    expect(remove).not.toHaveBeenCalled();
  });

test("a complete idle snapshot allows the existing canonical mutation handler", async () => {
  const send = vi.fn();
  const clear = vi.fn().mockResolvedValue({ sessionId: "s", cleared: true });
  const store = { getSessionSnapshot: vi.fn().mockResolvedValue({ nextCursor: null, requests: [{ sessionId: "s", status: "completed" }] }),
    clearSessionMessages: clear } as unknown as SessionStore;
  await handleAuthenticatedSessionMutation({ send } as unknown as WebSocket,
    { type: "session.messages.clear.request", sessionId: "s", correlationId: "c" }, store);
  expect(clear).toHaveBeenCalledWith("s");
  expect(JSON.parse(send.mock.calls[0]![0])).toMatchObject({ ok: true, cleared: true });
});
