import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { createAuthorityChannels } from "../../bridge/remote-authority/channels.js";
import { createAuthorityStore } from "../../bridge/remote-authority/store.js";
import { authorityTestBinding as binding, phoneFixture, remoteAuthorityFixture, verifiedRuntimePayload } from "./support/remote-authority-fixture.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const f = await remoteAuthorityFixture(); cleanups.push(f.cleanup);
  const paired = await f.pair();
  const channel = await f.channel(paired.phone, paired.invitation);
  return { ...f, ...paired, channel };
}

it("authenticates exact Unicode payload bytes and signs independently verifiable Runtime messages", async () => {
  const f = await fixture();
  const command = { type: "run_request", requestId: "request-1", sessionId: "session-1",
    text: "שלום 🌈 \"quoted\"\nline", toolPermissionMode: "ask", attachments: [{ filename: "דו״ח.txt", contentBase64: "aGVsbG8=" }] };
  const frame = f.channel.command(1, command);
  const accepted = await f.authority.accept(frame, binding, f.channel.connectionId);
  expect(accepted).toEqual({ channelId: frame.channelId, channelToken: f.channel.channelToken, commandId: "command-1", command });
  const body = { type: "relay.ack", id: accepted.commandId, runtimeId: binding.runtimeId,
    body: { requestId: "request-1", status: "accepted" } };
  const reply = await f.authority.message(frame.channelId, body, accepted.channelToken);
  expect(verifiedRuntimePayload(reply, f.invitation.computerPublicKey)).toMatchObject({ kind: "message",
    challenge: f.channel.challenge.challenge, sequence: 1, message: body });
  const differentPhone = phoneFixture();
  expect(() => verifiedRuntimePayload(reply, differentPhone.phonePublicKey)).toThrow("invalid Runtime signature");
});

it("rejects modifications to request text, permissions, attachments, signature and target", async () => {
  const f = await fixture();
  const original = f.channel.command();
  const raw = JSON.parse(original.payload);
  for (const command of [
    { ...raw.command, text: "different" },
    { ...raw.command, toolPermissionMode: "full_plus" },
    { ...raw.command, attachments: [{ filename: "changed", contentBase64: "aA==" }] },
  ]) {
    await expect(f.authority.accept({ ...original, payload: JSON.stringify({ ...raw, command }) }, binding, f.channel.connectionId))
      .rejects.toThrow("remote_authority_signature_invalid");
  }
  await expect(f.authority.accept({ ...original, payload: JSON.stringify(raw, null, 2) }, binding, f.channel.connectionId))
    .rejects.toThrow("remote_authority_signature_invalid");
  const otherRuntime = f.phone.envelope("authority.command", { ...raw, runtimeId: "other-runtime" });
  await expect(f.authority.accept(otherRuntime, binding, f.channel.connectionId)).rejects.toThrow("remote_authority_target_mismatch");
  const otherKey = phoneFixture().envelope("authority.command", raw);
  await expect(f.authority.accept(otherKey, binding, f.channel.connectionId)).rejects.toThrow("remote_authority_signature_invalid");
  await f.authority.accept(original, binding, f.channel.connectionId);
});

it("consumes sequence before dispatch, serializes consecutive admission and never resets on hello replay", async () => {
  const f = await fixture();
  const first = f.channel.command(1);
  const results = await Promise.all([
    f.authority.accept(first, binding, f.channel.connectionId),
    f.authority.accept(f.channel.command(2), binding, f.channel.connectionId),
  ]);
  expect(results.map(item => item.commandId)).toEqual(["command-1", "command-2"]);
  expect(await f.authority.hello(f.channel.hello, binding, f.channel.connectionId)).toEqual(f.channel.frame);
  await expect(f.authority.accept(first, binding, f.channel.connectionId)).rejects.toThrow("remote_authority_replay");
  await expect(f.authority.accept(f.channel.command(4), binding, f.channel.connectionId)).rejects.toThrow("remote_authority_replay");
  const duplicate = await Promise.allSettled([
    f.authority.accept(f.channel.command(3), binding, f.channel.connectionId),
    f.authority.accept(f.channel.command(3), binding, f.channel.connectionId),
  ]);
  expect(duplicate.filter(item => item.status === "fulfilled")).toHaveLength(1);
});

it("rejects old frames after reconnect or Runtime restart even if the relay reuses the channel ID", async () => {
  const f = await fixture();
  const old = f.channel.command();
  await expect(f.authority.accept(old, binding, "different-connection")).rejects.toThrow("remote_authority_channel_unavailable");
  await expect(f.authority.hello(f.channel.hello, binding, "different-connection")).rejects.toThrow("remote_authority_channel_unavailable");
  f.authority.disconnect(f.channel.connectionId);
  const renewed = await f.authority.hello(f.channel.hello, binding, "connection-2");
  expect(JSON.parse(renewed.payload).challenge).not.toBe(f.channel.challenge.challenge);
  await expect(f.authority.accept(old, binding, "connection-2")).rejects.toThrow("remote_authority_channel_unavailable");
  const restarted = f.make();
  await restarted.hello(f.channel.hello, binding, "connection-1");
  await expect(restarted.accept(old, binding, "connection-1")).rejects.toThrow("remote_authority_channel_unavailable");
});

it("blocks new commands after expiry while retaining authenticated output for already accepted work", async () => {
  const f = await fixture();
  await f.authority.accept(f.channel.command(), binding, f.channel.connectionId);
  f.advance(30 * 60_000);
  await expect(f.authority.accept(f.channel.command(2), binding, f.channel.connectionId)).rejects.toThrow("remote_authority_channel_expired");
  await expect(f.authority.hello(f.channel.hello, binding, f.channel.connectionId)).rejects.toThrow("remote_authority_channel_expired");
  const final = { type: "relay.event", runtimeId: binding.runtimeId, body: { type: "completed", requestId: "request-1", output: "done" } };
  expect(verifiedRuntimePayload(await f.authority.message(f.channel.hello.channelId, final, f.channel.channelToken), f.invitation.computerPublicKey)).toMatchObject({ message: final });
});

it("observes revocation from a separate local owner before accepting or signing more traffic", async () => {
  const f = await fixture();
  await f.authority.accept(f.channel.command(), binding, f.channel.connectionId);
  const otherOwner = f.make();
  const status = await otherOwner.status();
  await otherOwner.revoke(status.revision);
  await expect(f.authority.accept(f.channel.command(2), binding, f.channel.connectionId)).rejects.toThrow("remote_authority_unpaired");
  await expect(f.authority.message(f.channel.hello.channelId, { type: "relay.event", runtimeId: binding.runtimeId }, f.channel.channelToken)).rejects.toThrow("remote_authority_unpaired");
});

it("never signs user data for an unauthenticated challenge and bounds channel allocation", async () => {
  const f = await fixture();
  await expect(f.authority.message(f.channel.hello.channelId, { type: "relay.event", runtimeId: binding.runtimeId }, f.channel.channelToken)).rejects.toThrow("remote_authority_channel_unavailable");
  for (let index = 1; index < 32; index++) {
    await f.authority.hello({ ...f.channel.hello, channelId: randomUUID() }, binding, f.channel.connectionId);
  }
  await expect(f.authority.hello({ ...f.channel.hello, channelId: randomUUID() }, binding, f.channel.connectionId)).rejects.toThrow("remote_authority_channel_capacity");
  f.advance(30 * 60_000);
  await expect(f.authority.hello({ ...f.channel.hello, channelId: randomUUID() }, binding, f.channel.connectionId)).resolves.toMatchObject({ type: "authority.frame" });
});

it("keeps output sequence ordered across concurrent publications and rejects a wrong target", async () => {
  const f = await fixture();
  await f.authority.accept(f.channel.command(), binding, f.channel.connectionId);
  const replies = await Promise.all([1, 2, 3].map(number => f.authority.message(f.channel.hello.channelId,
    { type: "relay.event", runtimeId: binding.runtimeId, body: { number } }, f.channel.channelToken)));
  expect(replies.map(frame => verifiedRuntimePayload(frame, f.invitation.computerPublicKey).sequence)).toEqual([1, 2, 3]);
  await expect(f.authority.message(f.channel.hello.channelId, { type: "relay.event", runtimeId: "other" }, f.channel.channelToken)).rejects.toThrow("remote_authority_invalid_message");
});

it("preserves the existing ten-MiB attachment payload within the sixteen-MiB signed frame budget", async () => {
  const f = await fixture();
  const data = Buffer.alloc(10 * 1024 * 1024, 65).toString("base64");
  const upload = { type: "attachment.upload.request", sessionId: "session", requestId: "request",
    mimeType: "application/octet-stream", name: "large.bin", data };
  const frame = f.channel.command(1, upload);
  expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(16 * 1024 * 1024);
  const accepted = await f.authority.accept(frame, binding, f.channel.connectionId);
  expect(accepted.command.data).toBe(data);
});

it("retires only the named connection channel and never signs old output with a reused channel challenge", async () => {
  const f = await fixture();
  const oldCommand = f.channel.command();
  const accepted = await f.authority.accept(oldCommand, binding, f.channel.connectionId);
  const body = { type: "relay.event", runtimeId: binding.runtimeId, body: { type: "completed" } };
  const sendOld = () => f.authority.message(accepted.channelId, body, accepted.channelToken);
  f.authority.close(accepted.channelId, "other-connection");
  await expect(sendOld()).resolves.toMatchObject({ type: "authority.frame" });
  f.authority.close(accepted.channelId, f.channel.connectionId);
  const freshFrame = await f.authority.hello(f.channel.hello, binding, f.channel.connectionId);
  const fresh = verifiedRuntimePayload(freshFrame, f.invitation.computerPublicKey);
  const command = f.phone.envelope("authority.command", { ...JSON.parse(oldCommand.payload), challenge: fresh.challenge });
  const current = await f.authority.accept(command, binding, f.channel.connectionId);
  expect(current.channelToken).not.toBe(accepted.channelToken);
  await expect(sendOld()).rejects.toThrow("remote_authority_channel_unavailable");
  await expect(f.authority.accept(oldCommand, binding, f.channel.connectionId)).rejects.toThrow("remote_authority_channel_unavailable");
  expect(verifiedRuntimePayload(await f.authority.message(current.channelId, body, current.channelToken), f.invitation.computerPublicKey))
    .toMatchObject({ challenge: fresh.challenge, sequence: 1 });
});

it("allows repeated phone channel retirement without exhausting the Runtime connection", async () => {
  const f = await fixture();
  for (let index = 0; index < 40; index++) {
    const hello = { ...f.channel.hello, channelId: randomUUID() };
    await f.authority.hello(hello, binding, f.channel.connectionId);
    f.authority.close(hello.channelId, f.channel.connectionId);
  }
  await expect(f.authority.accept(f.channel.command(), binding, f.channel.connectionId)).resolves.toBeDefined();
});

it("rejects queued old output when a storage read races channel retirement and ID reuse", async () => {
  const f = await fixture();
  const store = createAuthorityStore(f.directory);
  let holdNextRead = false;
  let entered!: () => void; let release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const channels = createAuthorityChannels({ ...store, async read() {
    const record = await store.read();
    if (holdNextRead) { holdNextRead = false; entered(); await released; }
    return record;
  } }, () => 1_800_000_000_000);
  const first = await channels.hello(f.channel.hello, binding, "connection");
  const payload = JSON.parse(f.channel.command().payload);
  const oldCommand = f.phone.envelope("authority.command", { ...payload, challenge: JSON.parse(first.payload).challenge });
  const old = await channels.accept(oldCommand, binding, "connection");
  holdNextRead = true;
  const queued = channels.message(old.channelId, { type: "relay.event", runtimeId: binding.runtimeId }, old.channelToken);
  await reading;
  channels.close(old.channelId, "connection");
  const fresh = await channels.hello(f.channel.hello, binding, "connection");
  await channels.accept(f.phone.envelope("authority.command", { ...payload, challenge: JSON.parse(fresh.payload).challenge }), binding, "connection");
  const rejected = expect(queued).rejects.toThrow("remote_authority_channel_unavailable");
  release();
  await rejected;
});

it("cannot allocate a stale channel when disconnect occurs during the hello storage read", async () => {
  const f = await fixture();
  const store = createAuthorityStore(f.directory);
  let hold = true;
  let entered!: () => void; let release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const channels = createAuthorityChannels({ ...store, async read() {
    const record = await store.read();
    if (hold) { hold = false; entered(); await released; }
    return record;
  } }, () => 1_800_000_000_000);
  const delayed = channels.hello(f.channel.hello, binding, "old-connection");
  await reading;
  channels.disconnect("old-connection");
  const rejected = expect(delayed).rejects.toThrow("remote_authority_channel_unavailable");
  release();
  await rejected;
  await expect(channels.hello(f.channel.hello, binding, "new-connection")).resolves.toMatchObject({ type: "authority.frame" });
});
