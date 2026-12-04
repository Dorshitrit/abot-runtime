import {
  MAX_AUTHORITY_FRAME_BYTES, authorityError,
  type AuthorityPayload, type RemoteAuthorityBinding, type SignedAuthorityEnvelope,
} from "./contracts.js";

export function isAuthorityIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

export function isAuthorityKeyId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function authorityObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw authorityError();
  return value as Record<string, unknown>;
}

export function requireAuthorityFields(value: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(value).some(key => !fields.includes(key))) throw authorityError();
  if (fields.some(key => !Object.hasOwn(value, key))) throw authorityError();
}

export function normalizeAuthorityBinding(binding: RemoteAuthorityBinding): RemoteAuthorityBinding {
  if (!isAuthorityIdentifier(binding?.runtimeId)) throw authorityError();
  try {
    const url = new URL(binding.serverOrigin);
    if (url.protocol === "wss:") url.protocol = "https:";
    if (url.protocol === "ws:") url.protocol = "http:";
    const supportedLoopback = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !supportedLoopback) || url.username || url.password || url.search || url.hash)
      throw authorityError();
    if (url.pathname !== "/") throw authorityError();
    return { runtimeId: binding.runtimeId, serverOrigin: url.origin };
  } catch { throw authorityError(); }
}

export function readAuthorityEnvelope(value: unknown, type: SignedAuthorityEnvelope["type"]): SignedAuthorityEnvelope {
  const frame = authorityObject(value);
  const fields = ["type", "channelId", "payload", "signature"];
  if (type === "authority.pair") fields.push("proof");
  requireAuthorityFields(frame, fields);
  if (frame.type !== type || !isAuthorityIdentifier(frame.channelId)) throw authorityError();
  if (typeof frame.payload !== "string" || frame.payload.length === 0) throw authorityError();
  if (frame.payload.length > MAX_AUTHORITY_FRAME_BYTES || Buffer.from(frame.payload, "utf8").toString("utf8") !== frame.payload)
    throw authorityError();
  if (typeof frame.signature !== "string" || frame.signature.length > 100) throw authorityError();
  if (type === "authority.pair" && (typeof frame.proof !== "string" || frame.proof.length !== 43))
    throw authorityError();
  if (Buffer.byteLength(JSON.stringify(frame), "utf8") > MAX_AUTHORITY_FRAME_BYTES) throw authorityError();
  return frame as SignedAuthorityEnvelope;
}

export function readAuthorityPayload(frame: SignedAuthorityEnvelope): AuthorityPayload {
  let value: Record<string, unknown>;
  try { value = authorityObject(JSON.parse(frame.payload)); } catch { throw authorityError(); }
  if (value.v !== 1 || !isAuthorityIdentifier(value.runtimeId) || !isAuthorityKeyId(value.computerId))
    throw authorityError();
  if (value.channelId !== frame.channelId || typeof value.kind !== "string") throw authorityError();
  return value as AuthorityPayload;
}

export function requireAuthorityTarget(payload: AuthorityPayload, computerId: string, binding: RemoteAuthorityBinding): void {
  if (payload.computerId !== computerId || payload.runtimeId !== binding.runtimeId)
    throw authorityError("remote_authority_target_mismatch");
}

export function readPhoneName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 80 || /[\p{Cc}\p{Cf}]/u.test(value))
    throw authorityError();
  return value;
}
