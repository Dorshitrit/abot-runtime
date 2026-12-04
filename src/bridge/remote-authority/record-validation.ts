import { authorityError, type AuthorityFrame, type AuthorityRecord, type PairReceipt, type StoredInvitation } from "./contracts.js";
import { assertComputerKeyPair, authorityKeyId, decodeAuthorityBytes, verifyAuthoritySignature } from "./cryptography.js";
import { authorityObject, isAuthorityKeyId, normalizeAuthorityBinding, readPhoneName, requireAuthorityFields } from "./input.js";

function readInvitation(value: unknown): StoredInvitation | null {
  if (value === null) return null;
  const item = authorityObject(value);
  requireAuthorityFields(item, ["runtimeId", "serverOrigin", "pairingId", "secret", "expiresAt"]);
  const binding = normalizeAuthorityBinding(item as StoredInvitation);
  decodeAuthorityBytes(item.pairingId, 24);
  decodeAuthorityBytes(item.secret, 32);
  if (!Number.isSafeInteger(item.expiresAt) || (item.expiresAt as number) <= 0) throw authorityError();
  if (binding.serverOrigin !== item.serverOrigin) throw authorityError();
  return item as StoredInvitation;
}

function readReceipt(value: unknown, publicKey: string): PairReceipt | null {
  if (value === null) return null;
  const item = authorityObject(value);
  requireAuthorityFields(item, ["payloadHash", "proofHash", "frame"]);
  if (!isAuthorityKeyId(item.payloadHash) || !isAuthorityKeyId(item.proofHash)) throw authorityError();
  const frame = authorityObject(item.frame);
  requireAuthorityFields(frame, ["type", "channelId", "payload", "signature"]);
  if (frame.type !== "authority.frame" || typeof frame.channelId !== "string" ||
      typeof frame.payload !== "string" || typeof frame.signature !== "string") throw authorityError();
  if (!verifyAuthoritySignature(frame.payload, frame.signature, publicKey)) throw authorityError();
  return { payloadHash: item.payloadHash, proofHash: item.proofHash, frame: frame as AuthorityFrame };
}

export function readAuthorityRecord(value: unknown): AuthorityRecord {
  try {
    const item = authorityObject(value);
    requireAuthorityFields(item, ["version", "computerId", "computerPublicKey", "computerPrivateKey", "revision", "phone", "invitation", "receipt"]);
    if (item.version !== 1 || !Number.isSafeInteger(item.revision) || (item.revision as number) < 1)
      throw authorityError();
    if (typeof item.computerPublicKey !== "string" || typeof item.computerPrivateKey !== "string") throw authorityError();
    if (item.computerPrivateKey.length > 1024 || authorityKeyId(item.computerPublicKey) !== item.computerId)
      throw authorityError();
    assertComputerKeyPair(item.computerPrivateKey, item.computerPublicKey);
    let phone: AuthorityRecord["phone"] = null;
    if (item.phone !== null) {
      const entry = authorityObject(item.phone);
      requireAuthorityFields(entry, ["publicKey", "keyId", "deviceName"]);
      if (typeof entry.publicKey !== "string" || authorityKeyId(entry.publicKey) !== entry.keyId)
        throw authorityError();
      phone = { publicKey: entry.publicKey, keyId: entry.keyId as string, deviceName: readPhoneName(entry.deviceName) };
    }
    const invitation = readInvitation(item.invitation);
    const receipt = readReceipt(item.receipt, item.computerPublicKey);
    if (phone && invitation) throw authorityError();
    if (receipt && !phone) throw authorityError();
    return { version: 1, computerId: item.computerId as string, computerPublicKey: item.computerPublicKey,
      computerPrivateKey: item.computerPrivateKey, revision: item.revision as number, phone, invitation, receipt };
  } catch { throw authorityError("remote_authority_store_unavailable"); }
}
