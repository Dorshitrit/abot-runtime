import type { RemoteAuthority, RemoteAuthorityBinding, RemoteAuthorityInvitation } from "../../bridge/remote-authority/index.js";
import { readSocketPairingInvitation, type SocketPairingInvitation } from "../../bridge/socket-pairing-control.js";

export type UnifiedPhoneInvitation = Readonly<{
  type: "abot-pairing"; version: 2; serverUrl: string; pairingId: string; code: string; expiresAt: number;
  runtimeAuthority: RemoteAuthorityInvitation;
}>;

/** Compose both grants only inside the elected local owner. The relay receives no strong invitation fields. */
export async function createUnifiedPhoneInvitation(options: {
  authority: RemoteAuthority; binding: RemoteAuthorityBinding; expectedRevision: number;
  mint(): Promise<SocketPairingInvitation>; isCurrentConnection(): boolean;
}): Promise<UnifiedPhoneInvitation> {
  const status = await options.authority.status();
  if (status.revision !== options.expectedRevision) throw new Error("remote_authority_revision_conflict");
  if (status.state === "paired") throw new Error("remote_authority_already_paired");
  if (!options.isCurrentConnection()) throw new Error("socket_pairing_unavailable");
  const weak = readSocketPairingInvitation(await options.mint(), options.binding.serverOrigin);
  if (!options.isCurrentConnection()) throw new Error("socket_pairing_outcome_unknown");
  // A concurrent successful enrollment is rejected atomically by the authority's revision check.
  const runtimeAuthority = await options.authority.invite(options.binding, options.expectedRevision);
  if (!options.isCurrentConnection()) throw new Error("socket_pairing_outcome_unknown");
  const invitation: UnifiedPhoneInvitation = { ...weak, version: 2,
    expiresAt: Math.min(weak.expiresAt, runtimeAuthority.expiresAt), runtimeAuthority };
  if (invitation.expiresAt <= Date.now()) throw new Error("socket_pairing_expired");
  if (Buffer.byteLength(JSON.stringify(invitation), "utf8") > 4096) throw new Error("socket_pairing_invalid_response");
  return invitation;
}
