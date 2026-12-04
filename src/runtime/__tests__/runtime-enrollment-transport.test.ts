import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { probeRuntimeConnection, runtimeConnectionAuthorization, type RuntimeKeyConnection } from "../../bridge/runtime-socket-authentication.js";
import { createRuntimeTransportIdentity, readRuntimeTransportIdentity, runtimeTransportServerOrigin } from "../../bridge/runtime-transport-identity.js";
import { startAgentBridge } from "../../bridge/start-agent-bridge.js";

vi.mock("../../shared/load-dotenv.js", () => ({ loadDotEnvFile: vi.fn() }));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function fixture(enroll = true) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  cleanups.push(async () => { for (const peer of server.clients) peer.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected local address");
  const connection: RuntimeKeyConnection = { runtimeId: "MacStudio", url: `ws://127.0.0.1:${address.port}/agent-bridge`, identity: createRuntimeTransportIdentity(),
    ...(enroll && { enrollment: { invitationId: randomUUID(), invitationCode: randomBytes(32).toString("base64url"), expiresAt: Date.now() + 300_000 } }) };
  function challenge(update: object = {}) {
    return { type: "runtime.auth.challenge", v: 1, runtimeId: connection.runtimeId, keyId: connection.identity.keyId,
      mode: enroll ? "enroll" : "key", invitationId: connection.enrollment?.invitationId ?? null,
      serverOrigin: runtimeTransportServerOrigin(connection.url), challenge: randomBytes(32).toString("base64url"), expiresAt: Date.now() + 10_000, ...update };
  }
  const receipt = { type: "runtime.auth.ok", v: 1, runtimeId: connection.runtimeId, keyId: connection.identity.keyId };
  return { server, connection, challenge, receipt };
}

it("authenticates an enrollment with the exact bound challenge and never registers during a probe", async () => {
  const f = await fixture(), messages: unknown[] = [];
  f.server.on("connection", (peer, request) => {
    expect(request.headers.authorization).toBe(runtimeConnectionAuthorization(f.connection));
    expect(request.headers.authorization).not.toContain(f.connection.identity.privateKey);
    const challenge = f.challenge();
    peer.send(JSON.stringify(challenge));
    peer.on("message", raw => {
      const proof = JSON.parse(raw.toString());
      messages.push(proof);
      expect(Object.keys(proof).sort()).toEqual(["signature", "type", "v"]);
      const payload = ["abot.runtime.auth.v1", challenge.serverOrigin, "/agent-bridge", challenge.runtimeId,
        challenge.keyId, challenge.mode, challenge.invitationId, challenge.challenge, challenge.expiresAt];
      const publicKey = createPublicKey({ key: Buffer.from(f.connection.identity.publicKey, "base64url"), type: "spki", format: "der" });
      expect(verify(null, Buffer.from(JSON.stringify(payload)), publicKey, Buffer.from(proof.signature, "base64url"))).toBe(true);
      peer.send(JSON.stringify(f.receipt));
    });
  });
  await probeRuntimeConnection(f.connection);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ type: "runtime.auth.proof", v: 1 });
});

it.each([
  { serverOrigin: "https://attacker.test" }, { mode: "key" }, { invitationId: randomUUID() },
  { runtimeId: "other" }, { keyId: "0".repeat(64) }, { extra: true }, { challenge: "short" },
])("rejects a challenge with wrong bindings without signing it: %j", async update => {
  const f = await fixture();
  const signed = vi.fn();
  f.server.on("connection", peer => { peer.on("message", signed); peer.send(JSON.stringify(f.challenge(update))); });
  await expect(probeRuntimeConnection(f.connection)).rejects.toThrow("socket_connection_rejected");
  expect(signed).not.toHaveBeenCalled();
});

it("rejects a success before proof and a second challenge on the same socket", async () => {
  const early = await fixture();
  early.server.on("connection", peer => peer.send(JSON.stringify(early.receipt)));
  await expect(probeRuntimeConnection(early.connection)).rejects.toThrow("socket_connection_rejected");
  const duplicate = await fixture();
  duplicate.server.on("connection", peer => {
    peer.send(JSON.stringify(duplicate.challenge()));
    peer.once("message", () => peer.send(JSON.stringify(duplicate.challenge())));
  });
  await expect(probeRuntimeConnection(duplicate.connection)).rejects.toThrow("socket_connection_rejected");
});

it("uses server-owned expiry while bounding the local exchange, allowing host clock skew", async () => {
  const f = await fixture(false);
  f.server.on("connection", peer => {
    peer.send(JSON.stringify(f.challenge({ expiresAt: 123456 })));
    peer.once("message", () => peer.send(JSON.stringify(f.receipt)));
  });
  await expect(probeRuntimeConnection(f.connection)).resolves.toBeUndefined();
});

it.each([false, true])("classifies rejected upgrades without bearer fallback (new server=%s)", async marker => {
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(`HTTP/1.1 401 Unauthorized\r\n${marker ? "ABot-Runtime-Auth: key-v1\r\n" : ""}Content-Length: 0\r\n\r\n`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected local address");
  const connection: RuntimeKeyConnection = { runtimeId: "MacStudio", url: `ws://127.0.0.1:${address.port}/agent-bridge`, identity: createRuntimeTransportIdentity() };
  await expect(probeRuntimeConnection(connection)).rejects.toThrow(marker ? "socket_connection_rejected" : "socket_connection_update_required");
});

it("gates normal registration and Runtime traffic until transport identity authentication succeeds", async () => {
  const f = await fixture(false);
  const messages: Record<string, unknown>[] = [];
  const handle = vi.fn(async () => {});
  let releaseReceipt: (() => void) | undefined;
  f.server.on("connection", peer => {
    peer.send(JSON.stringify(f.challenge()));
    peer.on("message", raw => {
      const message = JSON.parse(raw.toString());
      messages.push(message);
      if (message.type === "runtime.auth.proof") releaseReceipt = () => peer.send(JSON.stringify(f.receipt));
      if (message.type === "register") peer.send(JSON.stringify({ type: "registered", ok: true, agentId: f.connection.runtimeId }));
    });
  });
  const bridge = startAgentBridge({ ...f.connection, registrationRuntimeId: f.connection.runtimeId,
    requestHandler: { handle }, lifecycleTraceEnabled: false, heartbeatIntervalMs: 30_000 });
  cleanups.push(bridge.stop);
  await vi.waitFor(() => expect(releaseReceipt).toBeTypeOf("function"));
  expect(messages.map(row => row.type)).toEqual(["runtime.auth.proof"]);
  expect(bridge.getStatus().registered).toBe(false);
  releaseReceipt!();
  await vi.waitFor(() => expect(bridge.getStatus().registered).toBe(true));
  expect(messages.map(row => row.type)).toEqual(["runtime.auth.proof", "register"]);
  expect(handle).not.toHaveBeenCalled();
});

it("validates persisted key type, canonical encodings and matching private/public halves", () => {
  const identity = createRuntimeTransportIdentity();
  expect(readRuntimeTransportIdentity(identity)).toEqual(identity);
  expect(() => readRuntimeTransportIdentity({ ...identity, privateKey: createRuntimeTransportIdentity().privateKey })).toThrow("runtime_bridge_connection_invalid");
  expect(() => readRuntimeTransportIdentity({ ...identity, publicKey: identity.publicKey + "=" })).toThrow("runtime_bridge_connection_invalid");
});
