import type WebSocket from "ws";
import { afterEach, expect, test, vi } from "vitest";
import { createSocketPairingControl, SOCKET_PAIRING_FEATURE } from "../../bridge/socket-pairing-control.js";

afterEach(() => vi.useRealTimers());
function fixture() {
  const makeSocket = () => ({ readyState: 1, send: vi.fn((_data: string, callback: (error?: Error) => void) => callback()) });
  const initial = makeSocket();
  let current = initial;
  const control = createSocketPairingControl({ runtimeId: "MacStudio", serverOrigin: "https://relay.example",
    currentSocket: () => current as unknown as WebSocket, timeoutMs: 100 });
  const registered = (supported = true) => control.registered(current as unknown as WebSocket,
    { type: "registered", ok: true, agentId: "MacStudio", features: [SOCKET_PAIRING_FEATURE],
      serverFeatures: supported ? [SOCKET_PAIRING_FEATURE] : [] });
  const lastId = () => JSON.parse(current.send.mock.lastCall![0]).id as string;
  const expiresAt = Date.now() + 300_000;
  const grant = () => ({ type: "abot-pairing", version: 1, serverUrl: "https://relay.example",
    pairingId: "a".repeat(32), code: "123456", expiresAt });
  const reply = (changes: Record<string, unknown> = {}, socket = current) => control.receive(socket as unknown as WebSocket,
    { type: "socket.pairing.created", id: lastId(), runtimeId: "MacStudio", pairing: grant(), ...changes });
  return { control, initial, registered, lastId, grant, reply,
    rotate() { current = makeSocket(); return current; }, current: () => current };
}

test("only an independently advertised server capability can mint a scoped weak invitation", async () => {
  const f = fixture();
  await expect(f.control.create()).rejects.toThrow("socket_pairing_unavailable");
  f.registered(false);
  await expect(f.control.create()).rejects.toThrow("socket_pairing_unsupported");
  expect(f.initial.send).not.toHaveBeenCalled();
  f.registered();
  const result = f.control.create();
  const outbound = JSON.parse(f.initial.send.mock.lastCall![0]);
  expect(Object.keys(outbound).sort()).toEqual(["id", "type"]);
  expect(outbound).toMatchObject({ type: "socket.pairing.create", id: expect.any(String) });
  expect(outbound.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(f.reply()).toBe(true);
  await expect(result).resolves.toEqual(f.grant());
});

test.each([
  { runtimeId: "OtherRuntime" },
  { runtimeAuthority: { pairingSecret: "untrusted" } },
  { pairing: { type: "abot-pairing", version: 1, serverUrl: "https://other.example",
    pairingId: "a".repeat(32), code: "123456", expiresAt: Date.now() + 300_000 } },
  { pairing: { type: "abot-pairing", version: 1, serverUrl: "https://relay.example",
    pairingId: "a".repeat(32), code: "123456", expiresAt: 1 } },
])("rejects a mismatched or malformed relay invitation %#", async changes => {
  const f = fixture(); f.registered();
  const result = f.control.create();
  const rejected = expect(result).rejects.toThrow("socket_pairing_invalid_response");
  f.reply(changes);
  await rejected;
});

test("a late reply from a disconnected peer cannot complete the new peer's request", async () => {
  const f = fixture(); f.registered();
  const old = f.control.create();
  const oldRejected = expect(old).rejects.toThrow("socket_pairing_outcome_unknown");
  f.control.disconnect(f.initial as unknown as WebSocket);
  await oldRejected;
  const fresh = f.rotate(); f.registered();
  const result = f.control.create();
  let settled = false; void result.then(() => { settled = true; });
  f.reply({}, f.initial);
  await Promise.resolve();
  expect(settled).toBe(false);
  f.control.disconnect(f.initial as unknown as WebSocket);
  f.reply({}, fresh);
  await expect(result).resolves.toMatchObject({ serverUrl: "https://relay.example" });
});

test("bounds outstanding requests and reports timeout as unknown without automatic retry", async () => {
  vi.useFakeTimers();
  const f = fixture(); f.registered();
  const pending = f.control.create();
  const rejected = expect(pending).rejects.toThrow("socket_pairing_outcome_unknown");
  await expect(f.control.create()).rejects.toThrow("socket_pairing_busy");
  expect(f.control.receive(f.initial as unknown as WebSocket,
    { type: "socket.pairing.created", id: "unrelated", runtimeId: "MacStudio", pairing: f.grant() })).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  await rejected;
  expect(f.initial.send).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("send failure and shutdown release the pending request without exposing relay error contents", async () => {
  const f = fixture(); f.registered();
  f.initial.send.mockImplementationOnce(() => { throw new Error("private diagnostic"); });
  await expect(f.control.create()).rejects.toThrow("socket_pairing_outcome_unknown");
  const pending = f.control.create();
  const rejected = expect(pending).rejects.toThrow("socket_pairing_unavailable");
  f.reply({ type: "socket.pairing.error", code: "private relay token" });
  await rejected;
  const stopped = f.control.create();
  const stoppedRejected = expect(stopped).rejects.toThrow("socket_pairing_outcome_unknown");
  f.control.disconnect();
  await stoppedRejected;
});
