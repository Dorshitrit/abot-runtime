import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import type WebSocket from "ws";
import { createAuthenticatedBridgeTransport } from "../../bridge/authenticated-transport.js";
import { createRemoteAuthority, type AuthorityFrame } from "../../bridge/remote-authority/index.js";
import type { RuntimeConfig, SessionStore } from "../ports.js";
import type { RuntimeRequestHandler } from "../composition.js";
import { authorityTestBinding, pairFixture, remoteAuthorityFixture, verifiedRuntimePayload } from "./support/remote-authority-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function fixture() {
  const f = await remoteAuthorityFixture();
  cleanups.push(f.cleanup);
  const authority = createRemoteAuthority(f.config);
  const invitation = await authority.invite(authorityTestBinding, 0);
  const paired = pairFixture(invitation);
  await authority.pair(paired.frame, authorityTestBinding);
  const frames: Record<string, unknown>[] = [];
  let connected = true;
  const socket = { readyState: 1, send: (text: string, callback?: (error?: Error) => void) => {
    frames.push(JSON.parse(text)); callback?.();
  } } as unknown as WebSocket;
  const handle = vi.fn<RuntimeRequestHandler["handle"]>(async (_socket, _request, options) => { await options?.onAccepted?.(); });
  const sessionStore = { assertInteractiveSession: vi.fn(async () => {}) } as unknown as SessionStore;
  const transport = createAuthenticatedBridgeTransport({
    options: { runtimeConfig: f.config as RuntimeConfig, sessionStore }, requestHandler: { handle },
    runtimeId: authorityTestBinding.runtimeId, url: "wss://relay.example.test/agent-bridge", features: ["remote_authority_v1"],
    modelCatalog: { profiles: [] }, currentSocket: () => connected ? socket : undefined,
  });
  const channelId = randomUUID();
  await transport.receive(socket, 1, { type: "authority.hello", channelId, computerId: invitation.computerId,
    phoneKeyId: paired.phone.phoneKeyId });
  const challenge = verifiedRuntimePayload(frames.shift()! as AuthorityFrame, invitation.computerPublicKey);
  function command(sequence: number, value: Record<string, unknown>) {
    return paired.phone.envelope("authority.command", { v: 1, kind: "command", runtimeId: invitation.runtimeId,
      computerId: invitation.computerId, channelId, authorityRevision: challenge.authorityRevision,
      challenge: challenge.challenge, sequence, commandId: `command-${sequence}`, command: value });
  }
  const messages = () => frames.filter(frame => frame.type === "authority.frame")
    .map(frame => verifiedRuntimePayload(frame as AuthorityFrame, invitation.computerPublicKey).message as Record<string, any>);
  return { ...f, authority, invitation, paired, frames, socket, handle, transport, command, messages,
    disconnect() { connected = false; transport.disconnect(1); } };
}
const run = { type: "run_request", sessionId: "session-1", requestId: "request-1", text: "hello", toolPermissionMode: "ask" };

test("unsigned relay commands and tampered signed permissions never reach the request owner", async () => {
  const f = await fixture();
  await f.transport.receive(f.socket, 1, run);
  const frame = f.command(1, run);
  await f.transport.receive(f.socket, 1, { ...frame, payload: frame.payload.replace('"ask"', '"full_plus"') });
  expect(f.handle).not.toHaveBeenCalled();
  expect(f.frames.every(frame => frame.type === "authority.required")).toBe(true);
});

test("owner admission, not a relay receipt, creates the signed acknowledgement; replay cannot execute twice", async () => {
  const f = await fixture();
  const frame = f.command(1, run);
  await f.transport.receive(f.socket, 1, frame);
  await vi.waitFor(() => expect(f.messages()).toContainEqual(expect.objectContaining({
    type: "relay.ack", id: "command-1", body: { requestId: "request-1", sessionId: "session-1", status: "accepted" },
  })));
  await f.transport.receive(f.socket, 1, frame);
  expect(f.handle).toHaveBeenCalledTimes(1);
  expect(f.handle.mock.calls[0]![1]).toEqual(run);
});

test("signed remote fields cannot impersonate local authority or call administration", async () => {
  const f = await fixture();
  await f.transport.receive(f.socket, 1, f.command(1, { ...run, local: true }));
  await f.transport.receive(f.socket, 1, f.command(2, { type: "runtime.config.save", local: true }));
  await vi.waitFor(() => expect(f.messages().filter(value => value.type === "relay.error")).toHaveLength(2));
  expect(f.handle).not.toHaveBeenCalled();
});

test("rejected owner admission emits a signed failure and no accepted acknowledgement", async () => {
  const f = await fixture();
  f.handle.mockRejectedValueOnce(new Error("session_busy"));
  await f.transport.receive(f.socket, 1, f.command(1, run));
  await vi.waitFor(() => expect(f.messages()).toContainEqual(expect.objectContaining({ type: "relay.event",
    body: expect.objectContaining({ type: "failed", requestId: "request-1", sessionId: "session-1" }) })));
  expect(f.messages().some(value => value.type === "relay.ack")).toBe(false);
});

test("local revocation blocks an existing channel without relying on a relay disconnect", async () => {
  const f = await fixture();
  await f.authority.revoke((await f.authority.status()).revision);
  await f.transport.receive(f.socket, 1, f.command(1, run));
  expect(f.handle).not.toHaveBeenCalled();
  f.disconnect();
});

test("read-only capabilities are signed and include the supported owner permission modes", async () => {
  const f = await fixture();
  await f.transport.receive(f.socket, 1, f.command(1, { type: "authority.capabilities.request" }));
  await vi.waitFor(() => expect(f.messages()).toContainEqual(expect.objectContaining({ type: "relay.response", id: "command-1",
    body: expect.objectContaining({ type: "authority.capabilities.response", features: ["remote_authority_v1"],
      allowedModes: ["ask", "full_access", "full_plus"] }) })));
  expect(f.handle).not.toHaveBeenCalled();
});

test("pre-admission owner failures release bounded channel capacity", async () => {
  const f = await fixture();
  f.handle.mockRejectedValue(new Error("owner_unavailable"));
  for (let sequence = 1; sequence <= 513; sequence++) {
    await f.transport.receive(f.socket, 1, f.command(sequence, { ...run, requestId: `failed-${sequence}` }));
  }
  await vi.waitFor(() => expect(f.handle).toHaveBeenCalledTimes(513));
  await vi.waitFor(() => expect(f.messages().filter(message => message.type === "relay.error")).toHaveLength(513));
});

test("revocation while admission fails does not leave a rejected detached send", async () => {
  const f = await fixture();
  let reject!: (error: Error) => void;
  let view!: WebSocket;
  f.handle.mockImplementationOnce(socket => new Promise((_resolve, fail) => { view = socket; reject = fail; }));
  await f.transport.receive(f.socket, 1, f.command(1, run));
  await vi.waitFor(() => expect(f.handle).toHaveBeenCalledOnce());
  await f.authority.revoke((await f.authority.status()).revision);
  view.send(JSON.stringify({ type: "failed", requestId: run.requestId, sessionId: run.sessionId, error: "session_busy" }));
  reject(new Error("session_busy"));
  // Drain the file-backed signing attempts; Vitest also detects unhandled rejections.
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(f.messages()).toEqual([]);
});

test("replacement authority using the same channel ID receives only fresh signed responses", async () => {
  const f = await fixture();
  await f.transport.receive(f.socket, 1, f.command(1, { type: "authority.capabilities.request" }));
  await vi.waitFor(() => expect(f.messages()).toHaveLength(1));
  const old = JSON.parse(f.command(2, run).payload);
  const revoked = await f.authority.revoke((await f.authority.status()).revision);
  const invitation = await f.authority.invite(authorityTestBinding, revoked.revision);
  const next = pairFixture(invitation);
  await f.authority.pair(next.frame, authorityTestBinding);
  await f.transport.receive(f.socket, 1, { type: "authority.hello", channelId: old.channelId,
    computerId: invitation.computerId, phoneKeyId: next.phone.phoneKeyId });
  const challenge = verifiedRuntimePayload(f.frames.at(-1)! as AuthorityFrame, invitation.computerPublicKey);
  await f.transport.receive(f.socket, 1, next.phone.envelope("authority.command", { ...old, sequence: 1,
    authorityRevision: challenge.authorityRevision, challenge: challenge.challenge, commandId: "after-repair",
    command: { type: "authority.capabilities.request" } }));
  await vi.waitFor(() => expect(f.messages()).toContainEqual(expect.objectContaining({
    type: "relay.response", id: "after-repair" })));
});
