import { afterEach, expect, test } from "vitest";
import { createSocketConnectionService } from "../socket-connection/service.js";
import { createRemoteAuthority } from "../../bridge/remote-authority/index.js";
import { createEnvironmentPathsFixture } from "./support/environment-paths-fixture.js";
import { pairFixture } from "./support/remote-authority-fixture.js";
import { vi } from "vitest";
import type { AgentBridgeConnectionStatus } from "../../bridge/start-agent-bridge.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

test("phone authority survives transport edits and service reload, with independent local environment scope", async () => {
  const f = await createEnvironmentPathsFixture({ default: "prod", profiles: { prod: {}, dev: {} } });
  cleanup.push(f.dispose);
  const config = f.load("prod");
  const service = createSocketConnectionService(config);
  cleanup.push(service.stop);
  const api = service.management;
  expect(await api.phoneAuthorityStatus()).toMatchObject({ state: "unpaired", computerId: null });
  await expect(api.createPhoneInvitation({ expectedRevision: 0 })).rejects.toThrow("socket_connection_not_configured");
  await api.import({ bundle: { runtimeId: "MacStudio", agentBridgeUrl: "wss://relay.example.test/agent-bridge",
    runtimeToken: "x".repeat(43) }, expectedRevision: 0, confirmBinding: true });
  await expect(api.createPhoneInvitation({ expectedRevision: 0 })).rejects.toThrow("socket_pairing_unavailable");
  const invite = await createRemoteAuthority(config).invite({ runtimeId: "MacStudio", serverOrigin: "https://relay.example.test" }, 0);
  expect(invite).toMatchObject({ runtimeId: "MacStudio", serverOrigin: "https://relay.example.test" });
  const phone = pairFixture(invite);
  await createRemoteAuthority(config).pair(phone.frame, { runtimeId: invite.runtimeId, serverOrigin: invite.serverOrigin });
  const paired = await api.phoneAuthorityStatus();
  await api.pause({ expectedRevision: 1 });
  await api.forget({ expectedRevision: 2 });
  await service.stop();
  const restored = createSocketConnectionService(config);
  cleanup.push(restored.stop);
  expect(await restored.management.phoneAuthorityStatus()).toEqual(paired);
  expect(await createRemoteAuthority(f.load("dev")).status()).toMatchObject({ state: "unpaired", computerId: null });
  await expect(restored.management.revokePhoneAuthority({ expectedRevision: paired.revision - 1 }))
    .rejects.toThrow("remote_authority_revision_conflict");
  expect(await restored.management.revokePhoneAuthority({ expectedRevision: paired.revision }))
    .toMatchObject({ state: "unpaired", computerId: invite.computerId });
});

test("the elected service creates one combined invitation only through its active registered connection", async () => {
  const f = await createEnvironmentPathsFixture({ default: "prod", profiles: { prod: {} } }); cleanup.push(f.dispose);
  let live: AgentBridgeConnectionStatus | undefined;
  const mint = vi.fn(async () => ({ type: "abot-pairing" as const, version: 1 as const,
    serverUrl: "https://relay.example.test", pairingId: "a".repeat(32), code: "123456", expiresAt: Date.now() + 300_000 }));
  const service = createSocketConnectionService(f.load("prod"), {
    start() { live = { runtimeId: "MacStudio", url: "wss://relay.example.test/agent-bridge",
      connectionId: 1, state: "open", registered: true, reconnectAttempt: 0 }; },
    pause: async () => { live = undefined; }, stop: async () => { live = undefined; },
    getStatus: () => live, fence: () => () => {}, createPhoneInvitation: mint,
  }); cleanup.push(service.stop);
  const connection = await service.management.import({ bundle: { runtimeId: "MacStudio", agentBridgeUrl: "wss://relay.example.test/agent-bridge",
    runtimeToken: "x".repeat(43) }, expectedRevision: 0, confirmBinding: true });
  expect(connection).toMatchObject({ state: "connected", error: null });
  const invitation = await service.management.createPhoneInvitation({ expectedRevision: 0 });
  expect(invitation).toMatchObject({ type: "abot-pairing", version: 2, runtimeAuthority: {
    runtimeId: "MacStudio", serverOrigin: "https://relay.example.test" } });
  expect(mint.mock.calls).toEqual([[]]);
  const phone = pairFixture(invitation.runtimeAuthority);
  await createRemoteAuthority(f.load("prod")).pair(phone.frame, { runtimeId: "MacStudio", serverOrigin: invitation.serverUrl });
  expect(await service.management.phoneAuthorityStatus()).toMatchObject({ state: "paired", phoneKeyId: phone.phone.phoneKeyId });
});
