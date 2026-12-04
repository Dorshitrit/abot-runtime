import { randomBytes } from "node:crypto";
import { INVITATION_LIFETIME_MS, authorityError, type AuthorityRecord, type RemoteAuthorityBinding,
  type RemoteAuthorityInvitation, type RemoteAuthorityStatus } from "./contracts.js";
import { createComputerIdentity } from "./cryptography.js";
import { normalizeAuthorityBinding } from "./input.js";
import type { AuthorityStore } from "./store.js";

export function authorityStatus(record: AuthorityRecord | undefined): RemoteAuthorityStatus {
  return {
    state: record?.phone ? "paired" : "unpaired",
    revision: record?.revision ?? 0,
    computerId: record?.computerId ?? null,
    computerPublicKey: record?.computerPublicKey ?? null,
    phoneKeyId: record?.phone?.keyId ?? null,
    deviceName: record?.phone?.deviceName ?? null,
    invitationExpiresAt: record?.invitation?.expiresAt ?? null,
  };
}

function requireRevision(record: AuthorityRecord | undefined, expected: number): void {
  if (!Number.isSafeInteger(expected) || expected < 0 || (record?.revision ?? 0) !== expected)
    throw authorityError("remote_authority_revision_conflict");
}

export function createAuthorityManagement(store: AuthorityStore, now: () => number, invalidate: () => void) {
  return {
    async status(): Promise<RemoteAuthorityStatus> { return authorityStatus(await store.read()); },
    async invite(input: RemoteAuthorityBinding, expectedRevision?: number): Promise<RemoteAuthorityInvitation> {
      const binding = normalizeAuthorityBinding(input);
      return store.change(previous => {
        if (expectedRevision !== undefined) requireRevision(previous, expectedRevision);
        if (previous?.phone) throw authorityError("remote_authority_already_paired");
        const record: AuthorityRecord = previous ?? {
          version: 1, ...createComputerIdentity(), revision: 0, phone: null, invitation: null, receipt: null,
        };
        const invitation = { ...binding, pairingId: randomBytes(24).toString("base64url"),
          secret: randomBytes(32).toString("base64url"), expiresAt: now() + INVITATION_LIFETIME_MS };
        const next = { ...record, revision: record.revision + 1, invitation };
        const result: RemoteAuthorityInvitation = {
          v: 1, kind: "abot.runtime.authority", ...binding,
          computerId: record.computerId, computerPublicKey: record.computerPublicKey,
          pairingId: invitation.pairingId, pairingSecret: invitation.secret, expiresAt: invitation.expiresAt,
        };
        return { record: next, result };
      }, true);
    },
    async revoke(expectedRevision: number): Promise<RemoteAuthorityStatus> {
      const next = await store.change(previous => {
        requireRevision(previous, expectedRevision);
        if (!previous) throw authorityError("remote_authority_unpaired");
        const record: AuthorityRecord = { ...previous, revision: previous.revision + 1,
          phone: null, invitation: null, receipt: null };
        return { record, result: authorityStatus(record) };
      });
      invalidate();
      return next;
    },
  };
}
