import { authorityError, type AuthorityFrame, type RemoteAuthorityBinding } from "./contracts.js";
import { authorityHash, authorityKeyId, signAuthorityFrame, verifyAuthoritySignature, verifyPairingProof } from "./cryptography.js";
import { isAuthorityKeyId, normalizeAuthorityBinding, readAuthorityEnvelope, readAuthorityPayload,
  readPhoneName, requireAuthorityFields, requireAuthorityTarget } from "./input.js";
import type { AuthorityStore } from "./store.js";

export function createAuthorityPairing(store: AuthorityStore, now: () => number) {
  return async function pair(value: unknown, input: RemoteAuthorityBinding): Promise<AuthorityFrame> {
    const binding = normalizeAuthorityBinding(input);
    const frame = readAuthorityEnvelope(value, "authority.pair");
    if (Buffer.byteLength(frame.payload, "utf8") > 4096) throw authorityError();
    const payload = readAuthorityPayload(frame);
    requireAuthorityFields(payload, ["v", "kind", "runtimeId", "computerId", "channelId",
      "pairingId", "phonePublicKey", "phoneKeyId", "deviceName"]);
    if (payload.kind !== "pair" || typeof payload.phonePublicKey !== "string" ||
        !isAuthorityKeyId(payload.phoneKeyId) || typeof payload.pairingId !== "string") throw authorityError();
    const publicKey = payload.phonePublicKey;
    const keyId = authorityKeyId(publicKey);
    if (payload.phoneKeyId !== keyId || !verifyAuthoritySignature(frame.payload, frame.signature, publicKey))
      throw authorityError("remote_authority_pairing_invalid");
    const deviceName = readPhoneName(payload.deviceName);
    const payloadHash = authorityHash(frame.payload);
    const proofHash = authorityHash(frame.proof!);
    return store.change(record => {
      if (!record) throw authorityError("remote_authority_unpaired");
      requireAuthorityTarget(payload, record.computerId, binding);
      if (record.phone) {
        if (record.phone.keyId === keyId && record.receipt?.payloadHash === payloadHash &&
            record.receipt.proofHash === proofHash) return { record, result: record.receipt.frame };
        throw authorityError("remote_authority_pairing_invalid");
      }
      const invitation = record.invitation;
      if (!invitation || invitation.pairingId !== payload.pairingId || invitation.expiresAt <= now())
        throw authorityError("remote_authority_pairing_invalid");
      if (invitation.runtimeId !== binding.runtimeId || invitation.serverOrigin !== binding.serverOrigin)
        throw authorityError("remote_authority_pairing_invalid");
      if (!verifyPairingProof(frame.payload, frame.proof!, invitation.secret))
        throw authorityError("remote_authority_pairing_invalid");
      const revision = record.revision + 1;
      const reply = signAuthorityFrame(record.computerPrivateKey, {
        v: 1, kind: "paired", runtimeId: binding.runtimeId, computerId: record.computerId,
        channelId: payload.channelId, pairingId: invitation.pairingId,
        phoneKeyId: keyId, authorityRevision: revision, ok: true,
      });
      return {
        record: { ...record, revision, phone: { publicKey, keyId, deviceName }, invitation: null,
          receipt: { payloadHash, proofHash, frame: reply } },
        result: reply,
      };
    });
  };
}
