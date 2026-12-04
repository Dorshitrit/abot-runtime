import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteAuthority, type AuthorityFrame, type RemoteAuthorityInvitation } from "../../../bridge/remote-authority/index.js";
import type { RuntimeConfig } from "../../ports.js";

export const authorityTestBinding = { runtimeId: "MacStudio", serverOrigin: "https://relay.example.test" };
export const signingPrefix = "ABOT-REMOTE-AUTHORITY-V1\n";

export function phoneFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const der = publicKey.export({ type: "spki", format: "der" });
  const point = der.subarray(der.length - 65);
  return {
    privateKey, publicKey,
    phonePublicKey: point.toString("base64url"),
    phoneKeyId: createHash("sha256").update(point).digest("hex"),
    envelope(type: "authority.command" | "authority.pair", payload: Record<string, unknown>, proof?: string) {
      const text = JSON.stringify(payload);
      return { type, channelId: payload.channelId as string, payload: text,
        signature: sign("sha256", Buffer.from(signingPrefix + text, "utf8"), privateKey).toString("base64url"),
        ...(proof !== undefined ? { proof } : {}) };
    },
  };
}

export function pairFixture(invitation: RemoteAuthorityInvitation, phone = phoneFixture(), channelId = randomUUID()) {
  const payload = { v: 1, kind: "pair", runtimeId: invitation.runtimeId, computerId: invitation.computerId,
    channelId, pairingId: invitation.pairingId, phonePublicKey: phone.phonePublicKey,
    phoneKeyId: phone.phoneKeyId, deviceName: "Dor’s phone" };
  const proof = createHmac("sha256", Buffer.from(invitation.pairingSecret, "base64url"))
    .update(signingPrefix + JSON.stringify(payload), "utf8").digest("base64url");
  return { phone, frame: phone.envelope("authority.pair", payload, proof) };
}

export function verifiedRuntimePayload(frame: AuthorityFrame, publicKey: string): Record<string, unknown> {
  const prefix = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
  const key = createPublicKey({ key: Buffer.concat([prefix, Buffer.from(publicKey, "base64url")]), type: "spki", format: "der" });
  if (!verify("sha256", Buffer.from(signingPrefix + frame.payload, "utf8"), key, Buffer.from(frame.signature, "base64url")))
    throw new Error("Fixture received invalid Runtime signature");
  return JSON.parse(frame.payload);
}

export async function remoteAuthorityFixture() {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "remote-authority-"));
  const config = { paths: { runtimeDir: directory } as RuntimeConfig["paths"] };
  let clock = 1_800_000_000_000;
  const make = () => createRemoteAuthority(config, { now: () => clock });
  const authority = make();
  return { directory, config, authority, make,
    advance(milliseconds: number) { clock += milliseconds; },
    cleanup: () => rm(directory, { recursive: true, force: true }),
    async pair() {
      const invitation = await authority.invite(authorityTestBinding, 0);
      const paired = pairFixture(invitation);
      await authority.pair(paired.frame, authorityTestBinding);
      return { ...paired, invitation };
    },
    async channel(phone: ReturnType<typeof phoneFixture>, invitation: RemoteAuthorityInvitation, id = randomUUID(), connectionId = "connection-1") {
      const hello = { type: "authority.hello", channelId: id, computerId: invitation.computerId, phoneKeyId: phone.phoneKeyId };
      const frame = await authority.hello(hello, authorityTestBinding, connectionId);
      const challenge = verifiedRuntimePayload(frame, invitation.computerPublicKey);
      return { hello, frame, challenge, connectionId, channelToken: String(challenge.challenge),
        command(sequence = 1, command: Record<string, unknown> = { type: "run_request", requestId: "request-1", sessionId: "session-1", text: "hello", toolPermissionMode: "ask" }) {
          return phone.envelope("authority.command", { v: 1, kind: "command", runtimeId: invitation.runtimeId,
            computerId: invitation.computerId, channelId: id, authorityRevision: challenge.authorityRevision,
            challenge: challenge.challenge, sequence, commandId: `command-${sequence}`, command });
        },
      };
    },
  };
}
