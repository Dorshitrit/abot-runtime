import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";

export type RuntimeTransportIdentity = Readonly<{ keyId: string; publicKey: string; privateKey: string }>;
export type RuntimeEnrollmentIntent = Readonly<{ invitationId: string; invitationCode: string; expiresAt: number }>;

const invalid = () => new Error("runtime_bridge_connection_invalid");
export const isRuntimeIdentifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
export const isEnrollmentIdentifier = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export function hasExactRuntimeFields(value: Record<string, unknown>, names: readonly string[]): boolean {
  return Object.keys(value).length === names.length && Object.keys(value).every(name => names.includes(name));
}
export function decodeRuntimeAuthBytes(value: unknown, length?: number): Buffer {
  if (typeof value !== "string" || value.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw invalid();
  if (length !== undefined && bytes.length !== length) throw invalid();
  return bytes;
}
export function runtimeTransportKeyId(publicKey: string): string {
  const bytes = decodeRuntimeAuthBytes(publicKey);
  const key = createPublicKey({ key: bytes, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519" || !key.export({ format: "der", type: "spki" }).equals(bytes)) throw invalid();
  return createHash("sha256").update(bytes).digest("hex");
}
export function createRuntimeTransportIdentity(): RuntimeTransportIdentity {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  return { keyId: runtimeTransportKeyId(publicKey), publicKey,
    privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url") };
}
export function readRuntimeTransportIdentity(value: unknown): RuntimeTransportIdentity {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
    const row = value as Record<string, unknown>;
    if (!hasExactRuntimeFields(row, ["keyId", "publicKey", "privateKey"])) throw invalid();
    if (typeof row.keyId !== "string" || typeof row.publicKey !== "string" || typeof row.privateKey !== "string") throw invalid();
    if (runtimeTransportKeyId(row.publicKey) !== row.keyId) throw invalid();
    const bytes = decodeRuntimeAuthBytes(row.privateKey);
    const key = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
    if (key.asymmetricKeyType !== "ed25519" || !key.export({ format: "der", type: "pkcs8" }).equals(bytes)) throw invalid();
    if (createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url") !== row.publicKey) throw invalid();
    return { keyId: row.keyId, publicKey: row.publicKey, privateKey: row.privateKey };
  } catch { throw invalid(); }
}
export function readRuntimeEnrollmentIntent(value: unknown): RuntimeEnrollmentIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const row = value as Record<string, unknown>;
  if (!hasExactRuntimeFields(row, ["invitationId", "invitationCode", "expiresAt"])) throw invalid();
  if (!isEnrollmentIdentifier(row.invitationId) || typeof row.invitationCode !== "string") throw invalid();
  decodeRuntimeAuthBytes(row.invitationCode, 32);
  if (!Number.isSafeInteger(row.expiresAt) || (row.expiresAt as number) <= 0) throw invalid();
  return { invitationId: row.invitationId, invitationCode: row.invitationCode, expiresAt: row.expiresAt as number };
}
export function runtimeTransportServerOrigin(url: string): string {
  const parsed = new URL(url);
  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  return parsed.origin;
}
export function validateRuntimeKeyUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096) throw invalid();
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !["wss:", "ws:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid();
  if (url.pathname !== "/agent-bridge") throw invalid();
  if (url.protocol === "ws:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw invalid();
  return url.href;
}
export function signRuntimeTransportChallenge(privateKey: string, fields: readonly unknown[]): string {
  const key = createPrivateKey({ key: decodeRuntimeAuthBytes(privateKey), format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(JSON.stringify(fields), "utf8"), key).toString("base64url");
}
