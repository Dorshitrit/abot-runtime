import {
  createHash, createHmac, createPrivateKey, createPublicKey, ECDH,
  generateKeyPairSync, sign, timingSafeEqual, verify, type KeyObject,
} from "node:crypto";
import { AUTHORITY_DOMAIN, authorityError, type AuthorityFrame } from "./contracts.js";

const publicKeyPrefix = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

export function decodeAuthorityBytes(value: unknown, bytes?: number): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw authorityError();
  const result = Buffer.from(value, "base64url");
  if (result.toString("base64url") !== value) throw authorityError();
  if (bytes !== undefined && result.length !== bytes) throw authorityError();
  return result;
}

export function authorityPublicKey(value: string): KeyObject {
  const raw = decodeAuthorityBytes(value, 65);
  if (raw[0] !== 4) throw authorityError();
  try {
    ECDH.convertKey(raw, "prime256v1");
    return createPublicKey({ key: Buffer.concat([publicKeyPrefix, raw]), format: "der", type: "spki" });
  } catch { throw authorityError(); }
}

export function authorityKeyId(publicKey: string): string {
  authorityPublicKey(publicKey);
  return createHash("sha256").update(decodeAuthorityBytes(publicKey, 65)).digest("hex");
}

export function authorityHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function authoritySigningBytes(payload: string): Buffer {
  return Buffer.from(AUTHORITY_DOMAIN + payload, "utf8");
}

export function createComputerIdentity() {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicDer = pair.publicKey.export({ format: "der", type: "spki" });
  const publicKey = publicDer.subarray(publicDer.length - 65).toString("base64url");
  return {
    computerId: authorityKeyId(publicKey),
    computerPublicKey: publicKey,
    computerPrivateKey: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

export function assertComputerKeyPair(privateKey: string, publicKey: string): void {
  try {
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
      throw authorityError();
    const actual = createPublicKey(key).export({ format: "der", type: "spki" });
    const expected = authorityPublicKey(publicKey).export({ format: "der", type: "spki" });
    if (!actual.equals(expected)) throw authorityError();
  } catch { throw authorityError("remote_authority_store_unavailable"); }
}

export function verifyAuthoritySignature(payload: string, signature: string, publicKey: string): boolean {
  try {
    const bytes = decodeAuthorityBytes(signature);
    if (bytes.length < 8 || bytes.length > 72) return false;
    return verify("sha256", authoritySigningBytes(payload), authorityPublicKey(publicKey), bytes);
  } catch { return false; }
}

export function signAuthorityFrame(privateKey: string, payload: Record<string, unknown>): AuthorityFrame {
  const text = JSON.stringify(payload);
  const signature = sign("sha256", authoritySigningBytes(text), privateKey).toString("base64url");
  return { type: "authority.frame", channelId: payload.channelId as string, payload: text, signature };
}

export function verifyPairingProof(payload: string, proof: string, secret: string): boolean {
  try {
    const expected = createHmac("sha256", decodeAuthorityBytes(secret, 32))
      .update(authoritySigningBytes(payload)).digest();
    const actual = decodeAuthorityBytes(proof, 32);
    return timingSafeEqual(actual, expected);
  } catch { return false; }
}
