export const REMOTE_AUTHORITY_FEATURE = "remote_authority_v1";
export const AUTHORITY_DOMAIN = "ABOT-REMOTE-AUTHORITY-V1\n";
export const MAX_AUTHORITY_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_AUTHORITY_SEQUENCE = 2_147_483_647;
export const INVITATION_LIFETIME_MS = 5 * 60_000;
export const CHANNEL_LIFETIME_MS = 30 * 60_000;

export type RemoteAuthorityBinding = Readonly<{ runtimeId: string; serverOrigin: string }>;
export type AuthorityFrame = Readonly<{
  type: "authority.frame";
  channelId: string;
  payload: string;
  signature: string;
}>;
export type SignedAuthorityEnvelope = Readonly<{
  type: "authority.command" | "authority.pair";
  channelId: string;
  payload: string;
  signature: string;
  proof?: string;
}>;
export type AuthorityPayload = Record<string, unknown> & {
  v: 1;
  kind: string;
  runtimeId: string;
  computerId: string;
  channelId: string;
};
export type PhoneIdentity = Readonly<{ publicKey: string; keyId: string; deviceName: string }>;
export type StoredInvitation = RemoteAuthorityBinding & Readonly<{
  pairingId: string;
  secret: string;
  expiresAt: number;
}>;
export type PairReceipt = Readonly<{
  payloadHash: string;
  proofHash: string;
  frame: AuthorityFrame;
}>;
export type AuthorityRecord = {
  version: 1;
  computerId: string;
  computerPublicKey: string;
  computerPrivateKey: string;
  revision: number;
  phone: PhoneIdentity | null;
  invitation: StoredInvitation | null;
  receipt: PairReceipt | null;
};
export type RemoteAuthorityStatus = Readonly<{
  state: "unpaired" | "paired";
  revision: number;
  computerId: string | null;
  computerPublicKey: string | null;
  phoneKeyId: string | null;
  deviceName: string | null;
  invitationExpiresAt: number | null;
}>;
export type RemoteAuthorityInvitation = RemoteAuthorityBinding & Readonly<{
  v: 1;
  kind: "abot.runtime.authority";
  computerId: string;
  computerPublicKey: string;
  pairingId: string;
  pairingSecret: string;
  expiresAt: number;
}>;
export type AcceptedAuthorityCommand = Readonly<{
  channelId: string;
  channelToken: string;
  commandId: string;
  command: Record<string, unknown>;
}>;

export function authorityError(code = "remote_authority_invalid_message"): Error {
  return new Error(code);
}
