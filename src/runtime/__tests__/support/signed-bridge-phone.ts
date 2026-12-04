import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import type WebSocket from "ws";
import { createRemoteAuthority, type AuthorityFrame } from "../../../bridge/remote-authority/index.js";
import type { RuntimeConfig } from "../../ports.js";
import { pairFixture, verifiedRuntimePayload } from "./remote-authority-fixture.js";

/** Real phone signatures and Runtime verification; only model/tool effects are fixture-owned. */
export async function createSignedBridgePhone(config: RuntimeConfig, url: string, runtimeId = config.runtimeId) {
  const authority = createRemoteAuthority(config);
  const binding = { runtimeId, serverOrigin: new URL(url).origin };
  const invitation = await authority.invite(binding);
  const { phone, frame } = pairFixture(invitation);
  await authority.pair(frame, binding);
  let socket: WebSocket | undefined;
  let channelId = "";
  let challenge: Record<string, unknown> | undefined;
  let sequence = 0;
  let received = 0;

  return {
    connect(connected: WebSocket) {
      socket = connected;
      channelId = randomUUID();
      challenge = undefined;
      sequence = received = 0;
      connected.send(JSON.stringify({ type: "authority.hello", channelId,
        computerId: invitation.computerId, phoneKeyId: phone.phoneKeyId }));
    },
    async ready() {
      await vi.waitFor(() => expect(challenge, "expected signed Runtime challenge").toBeDefined(), { timeout: 5000 });
    },
    receive(value: Record<string, unknown>): Record<string, unknown> | undefined {
      if (value.type !== "authority.frame") return value;
      const payload = verifiedRuntimePayload(value as AuthorityFrame, invitation.computerPublicKey);
      expect(payload).toMatchObject({ v: 1, runtimeId, computerId: invitation.computerId, channelId });
      if (payload.kind === "challenge") {
        expect(payload.phoneKeyId).toBe(phone.phoneKeyId);
        challenge = payload;
        return undefined;
      }
      expect(payload.kind).toBe("message");
      expect(payload.challenge).toBe(challenge?.challenge);
      expect(payload.authorityRevision).toBe(challenge?.authorityRevision);
      expect(payload.sequence).toBe(++received);
      const message = payload.message as Record<string, unknown>;
      expect(message.runtimeId).toBe(runtimeId);
      if (message.type === "relay.response") return message.body as Record<string, unknown>;
      if (message.type === "relay.event") return message.body as Record<string, unknown>;
      if (message.type === "relay.error") return { ...message, correlationId: message.id };
      return message;
    },
    send(value: Record<string, unknown>) {
      if (!socket || !challenge) throw new Error("fixture_phone_not_authenticated");
      const { correlationId, ...command } = value;
      sequence++;
      const commandId = typeof correlationId === "string" ? correlationId : `fixture-send-${sequence}`;
      const envelope = phone.envelope("authority.command", {
        v: 1, kind: "command", runtimeId, computerId: invitation.computerId,
        channelId, challenge: challenge.challenge, authorityRevision: challenge.authorityRevision,
        sequence, commandId, command,
      });
      socket.send(JSON.stringify(envelope));
    },
  };
}
