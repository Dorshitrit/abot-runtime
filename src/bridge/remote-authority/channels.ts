import { randomBytes } from "node:crypto";
import {
  CHANNEL_LIFETIME_MS, MAX_AUTHORITY_FRAME_BYTES, MAX_AUTHORITY_SEQUENCE, authorityError,
  type AcceptedAuthorityCommand, type AuthorityFrame, type AuthorityRecord, type RemoteAuthorityBinding,
} from "./contracts.js";
import { signAuthorityFrame, verifyAuthoritySignature } from "./cryptography.js";
import { authorityObject, isAuthorityIdentifier, normalizeAuthorityBinding, readAuthorityEnvelope,
  readAuthorityPayload, requireAuthorityFields, requireAuthorityTarget } from "./input.js";
import type { AuthorityStore } from "./store.js";

type Channel = {
  id: string;
  connectionId: string;
  binding: RemoteAuthorityBinding;
  revision: number;
  phoneKeyId: string;
  challenge: string;
  expiresAt: number;
  inbound: number;
  outbound: number;
  authenticated: boolean;
  receipt: AuthorityFrame;
};

function requirePairedRecord(record: AuthorityRecord | undefined): AuthorityRecord & { phone: NonNullable<AuthorityRecord["phone"]> } {
  if (!record?.phone) throw authorityError("remote_authority_unpaired");
  return record as AuthorityRecord & { phone: NonNullable<AuthorityRecord["phone"]> };
}

function requireChannelAuthority(channel: Channel | undefined, record: AuthorityRecord): asserts channel is Channel {
  if (!channel || !record.phone || channel.revision !== record.revision || channel.phoneKeyId !== record.phone.keyId)
    throw authorityError("remote_authority_channel_unavailable");
}

export function createAuthorityChannels(store: AuthorityStore, now: () => number) {
  const channels = new Map<string, Channel>();
  let admissionTail: Promise<unknown> = Promise.resolve();
  let deliveryTail: Promise<unknown> = Promise.resolve();
  let lifecycleEpoch = 0;

  function pruneUnclaimedChannels(record: AuthorityRecord): void {
    for (const [id, channel] of channels) {
      if (channel.revision !== record.revision || channel.phoneKeyId !== record.phone?.keyId) {
        channels.delete(id);
        continue;
      }
      if (!channel.authenticated && channel.expiresAt <= now()) channels.delete(id);
    }
  }

  async function hello(value: unknown, input: RemoteAuthorityBinding, connectionId: string): Promise<AuthorityFrame> {
    const binding = normalizeAuthorityBinding(input);
    const request = authorityObject(value);
    requireAuthorityFields(request, ["type", "channelId", "computerId", "phoneKeyId"]);
    if (request.type !== "authority.hello" || !isAuthorityIdentifier(request.channelId) || !connectionId)
      throw authorityError();
    const epoch = lifecycleEpoch;
    const record = requirePairedRecord(await store.read());
    if (epoch !== lifecycleEpoch) throw authorityError("remote_authority_channel_unavailable");
    if (request.computerId !== record.computerId || request.phoneKeyId !== record.phone.keyId)
      throw authorityError("remote_authority_channel_unavailable");
    pruneUnclaimedChannels(record);
    const previous = channels.get(request.channelId);
    if (previous) {
      requireChannelAuthority(previous, record);
      if (previous.connectionId !== connectionId || previous.binding.runtimeId !== binding.runtimeId ||
          previous.binding.serverOrigin !== binding.serverOrigin) throw authorityError("remote_authority_channel_unavailable");
      if (previous.expiresAt <= now()) throw authorityError("remote_authority_channel_expired");
      return previous.receipt;
    }
    if (channels.size >= 32) throw authorityError("remote_authority_channel_capacity");
    const challenge = randomBytes(32).toString("base64url");
    const expiresAt = now() + CHANNEL_LIFETIME_MS;
    const receipt = signAuthorityFrame(record.computerPrivateKey, {
      v: 1, kind: "challenge", runtimeId: binding.runtimeId, computerId: record.computerId,
      channelId: request.channelId, phoneKeyId: record.phone.keyId,
      authorityRevision: record.revision, challenge, expiresAt,
    });
    channels.set(request.channelId, { id: request.channelId, connectionId, binding,
      phoneKeyId: record.phone.keyId, revision: record.revision, challenge, expiresAt,
      inbound: 0, outbound: 0, authenticated: false, receipt });
    return receipt;
  }

  async function acceptCommand(value: unknown, input: RemoteAuthorityBinding, connectionId: string): Promise<AcceptedAuthorityCommand> {
    const binding = normalizeAuthorityBinding(input);
    const frame = readAuthorityEnvelope(value, "authority.command");
    const record = requirePairedRecord(await store.read());
    if (!verifyAuthoritySignature(frame.payload, frame.signature, record.phone.publicKey))
      throw authorityError("remote_authority_signature_invalid");
    const payload = readAuthorityPayload(frame);
    requireAuthorityFields(payload, ["v", "kind", "runtimeId", "computerId", "channelId",
      "authorityRevision", "challenge", "sequence", "commandId", "command"]);
    if (payload.kind !== "command" || !isAuthorityIdentifier(payload.commandId)) throw authorityError();
    const command = authorityObject(payload.command);
    if (typeof command.type !== "string" || !command.type || command.type.length > 128) throw authorityError();
    requireAuthorityTarget(payload, record.computerId, binding);
    const channel = channels.get(frame.channelId);
    requireChannelAuthority(channel, record);
    if (channel.connectionId !== connectionId || channel.binding.runtimeId !== binding.runtimeId ||
        channel.binding.serverOrigin !== binding.serverOrigin) throw authorityError("remote_authority_channel_unavailable");
    if (payload.authorityRevision !== record.revision || payload.challenge !== channel.challenge)
      throw authorityError("remote_authority_channel_unavailable");
    if (channel.expiresAt <= now()) throw authorityError("remote_authority_channel_expired");
    if (!Number.isSafeInteger(payload.sequence) || payload.sequence !== channel.inbound + 1 ||
        (payload.sequence as number) > MAX_AUTHORITY_SEQUENCE) throw authorityError("remote_authority_replay");
    // No await between sequence validation and consumption. Dispatch happens only after this returns.
    channel.inbound = payload.sequence as number;
    channel.authenticated = true;
    return { channelId: channel.id, channelToken: channel.challenge, commandId: payload.commandId, command };
  }

  async function signMessage(channelId: string, value: Record<string, unknown>, channelToken: string): Promise<AuthorityFrame> {
    const record = requirePairedRecord(await store.read());
    const channel = channels.get(channelId);
    requireChannelAuthority(channel, record);
    if (channel.challenge !== channelToken) throw authorityError("remote_authority_channel_unavailable");
    if (!channel.authenticated) throw authorityError("remote_authority_channel_unavailable");
    const message = authorityObject(value);
    if (!["relay.response", "relay.ack", "relay.event", "relay.error"].includes(message.type as string) ||
        message.runtimeId !== channel.binding.runtimeId) throw authorityError();
    if (channel.outbound >= MAX_AUTHORITY_SEQUENCE) throw authorityError("remote_authority_channel_capacity");
    const sequence = channel.outbound + 1;
    const frame = signAuthorityFrame(record.computerPrivateKey, {
      v: 1, kind: "message", runtimeId: channel.binding.runtimeId, computerId: record.computerId,
      channelId, authorityRevision: record.revision, challenge: channel.challenge, sequence, message,
    });
    if (Buffer.byteLength(JSON.stringify(frame), "utf8") > MAX_AUTHORITY_FRAME_BYTES) throw authorityError();
    channel.outbound = sequence;
    return frame;
  }

  return {
    hello,
    accept(value: unknown, input: RemoteAuthorityBinding, connectionId: string): Promise<AcceptedAuthorityCommand> {
      const result = admissionTail.then(() => acceptCommand(value, input, connectionId));
      admissionTail = result.catch(() => undefined);
      return result;
    },
    message(channelId: string, value: Record<string, unknown>, channelToken: string): Promise<AuthorityFrame> {
      const result = deliveryTail.then(() => signMessage(channelId, value, channelToken));
      deliveryTail = result.catch(() => undefined);
      return result;
    },
    close(channelId: string, connectionId: string): void {
      if (channels.get(channelId)?.connectionId !== connectionId) return;
      lifecycleEpoch++;
      channels.delete(channelId);
    },
    disconnect(connectionId: string): void {
      lifecycleEpoch++;
      for (const [id, channel] of channels) if (channel.connectionId === connectionId) channels.delete(id);
    },
    invalidate(): void { lifecycleEpoch++; channels.clear(); },
  };
}
