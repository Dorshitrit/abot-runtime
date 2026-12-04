import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSocketConnectionService } from "../socket-connection/service.js";
import { createSocketConnectionStore } from "../socket-connection/store.js";
import { createRemoteAuthority } from "../../bridge/remote-authority/index.js";
import { createAgentNotificationJournal } from "../../bridge/agent-notification-journal.js";
import { readRuntimeEnrollmentBundle } from "../socket-connection/enrollment-bundle.js";
import type { RuntimeKeyConnection } from "../../bridge/runtime-socket-authentication.js";
import { createEnvironmentPathsFixture } from "./support/environment-paths-fixture.js";
import { pairFixture } from "./support/remote-authority-fixture.js";
import * as lockAcquisition from "../adapters/long-term-memory/file-lock/acquisition.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
function invitation() {
  return { type: "abot-runtime-enrollment", version: 1, runtimeId: "MacStudio", agentBridgeUrl: "wss://example.test/agent-bridge",
    invitationId: randomUUID(), invitationCode: randomBytes(32).toString("base64url"), expiresAt: Date.now() + 300_000 };
}
async function fixture() {
  const f = await createEnvironmentPathsFixture({ default: "prod", profiles: { prod: {}, dev: {} } });
  cleanups.push(f.dispose);
  const config = f.load("prod");
  const store = createSocketConnectionStore(config);
  const probe = vi.fn<(connection: RuntimeKeyConnection) => Promise<void>>(async () => {});
  function service() {
    const result = createSocketConnectionService(config, undefined, undefined, probe);
    cleanups.push(result.stop);
    return result;
  }
  return { ...f, config, store, probe, service };
}

it("stores a private transport identity before contacting Socket and preserves phone pairing", async () => {
  const f = await fixture(), bundle = invitation(), service = f.service();
  const authority = createRemoteAuthority(f.config);
  const binding = { runtimeId: bundle.runtimeId, serverOrigin: "https://example.test" };
  const phoneInvitation = await authority.invite(binding, 0);
  await authority.pair(pairFixture(phoneInvitation).frame, binding);
  const phoneBefore = await authority.status();
  f.probe.mockImplementation(async connection => {
    expect((await f.store.read())?.connection).toEqual(connection);
    const dir = join(f.config.paths.sharedDir, "socket-connections");
    const legacyName = (await readdir(dir)).find(name => /^[a-f0-9]{64}\.json$/.test(name))!;
    expect(JSON.parse(await readFile(join(dir, legacyName), "utf8"))).toMatchObject({ version: 1, enabled: false, connection: null });
  });
  const result = await service.management.import({ bundle, confirmBinding: true, expectedRevision: 0 });
  expect(result).toMatchObject({ revision: 2, source: "managed", remoteRuntimeId: bundle.runtimeId, error: null });
  const record = await f.store.read();
  expect(record).toMatchObject({ version: 2, enabled: true, connection: { identity: { keyId: expect.any(String) } } });
  expect(record?.connection).not.toHaveProperty("token");
  expect(record?.connection).not.toHaveProperty("enrollment");
  expect(await authority.status()).toEqual(phoneBefore);
  const dir = join(f.config.paths.sharedDir, "socket-connections");
  const keyFile = (await readdir(dir)).find(name => name.endsWith(".key.json"))!;
  const text = await readFile(join(dir, keyFile), "utf8");
  expect(text).not.toContain(bundle.invitationCode);
  if (process.platform !== "win32") expect((await lstat(join(dir, keyFile))).mode & 0o077).toBe(0);
});

it("retries a lost receipt after restart with the same persisted key, including an expired invitation", async () => {
  const f = await fixture(), bundle = invitation(), first = f.service();
  f.probe.mockRejectedValueOnce(new Error("socket_connection_enrollment_unknown"));
  expect(await first.management.import({ bundle, confirmBinding: true, expectedRevision: 0 }))
    .toMatchObject({ revision: 1, error: "socket_connection_enrollment_unknown" });
  const pending = (await f.store.read())!.connection! as RuntimeKeyConnection;
  await first.stop();
  await f.store.change(1, () => ({ connection: { ...pending, enrollment: { ...pending.enrollment!, expiresAt: 1 } }, enabled: true, format: "bundle" }));
  const restarted = f.service();
  await restarted.recover();
  expect(f.probe.mock.calls[1]![0].identity).toEqual(pending.identity);
  expect(f.probe.mock.calls[1]![0].enrollment?.expiresAt).toBe(1);
  expect((await f.store.read())!.connection).not.toHaveProperty("enrollment");
});

it("reissued invitations retain a pending key and cannot overwrite an enrolled binding with bearer auth", async () => {
  const f = await fixture(), bundle = invitation(), service = f.service();
  f.probe.mockRejectedValueOnce(new Error("socket_connection_rejected"));
  await service.management.import({ bundle, confirmBinding: true, expectedRevision: 0 });
  const key = (await f.store.read())!.connection!.identity;
  await service.management.import({ bundle: { ...bundle, invitationId: randomUUID(), invitationCode: randomBytes(32).toString("base64url") },
    confirmBinding: true, expectedRevision: 1 });
  expect((await f.store.read())!.connection!.identity).toEqual(key);
  await expect(service.management.import({ bundle: { runtimeId: bundle.runtimeId, agentBridgeUrl: bundle.agentBridgeUrl, runtimeToken: "x".repeat(43) },
    confirmBinding: true, expectedRevision: 3 })).rejects.toThrow("socket_connection_downgrade_rejected");
});

it("exposes a safe recovery failure and resumes the same pending identity", async () => {
  const f = await fixture(), first = f.service();
  f.probe.mockRejectedValueOnce(new Error("socket_connection_enrollment_unknown"));
  await first.management.import({ bundle: invitation(), confirmBinding: true, expectedRevision: 0 });
  const pendingKey = (await f.store.read())!.connection!.identity;
  await first.stop();
  const restarted = f.service();
  f.probe.mockRejectedValueOnce(new Error("socket_connection_rejected"));
  await expect(restarted.recover()).rejects.toThrow("socket_connection_rejected");
  expect(await restarted.management.status()).toMatchObject({ state: "offline", error: "socket_connection_rejected", revision: 1 });
  expect(await restarted.management.resume({ expectedRevision: 1 })).toMatchObject({ error: null, revision: 3 });
  expect(f.probe.mock.calls[2]![0].identity).toEqual(pendingKey);
});

it("keeps paused/forgotten intent from re-enrolling or restoring stale environment credentials", async () => {
  const f = await fixture(), service = f.service();
  f.probe.mockRejectedValueOnce(new Error("socket_connection_enrollment_unknown"));
  await service.management.import({ bundle: invitation(), confirmBinding: true, expectedRevision: 0 });
  await service.management.pause({ expectedRevision: 1 });
  await service.stop();
  const restarted = f.service();
  await restarted.recover();
  expect(f.probe).toHaveBeenCalledTimes(1);
  await restarted.management.forget({ expectedRevision: 2 });
  await restarted.stop();
  const transport = { start: vi.fn(), pause: vi.fn(async () => {}), stop: vi.fn(async () => {}), getStatus: () => undefined, fence: () => undefined };
  const next = createSocketConnectionService(f.config, transport, { runtimeId: "prod", url: "wss://example.test/agent-bridge", token: "old-env-token" }, f.probe);
  cleanups.push(next.stop);
  await next.recover();
  await next.startLegacy({ runtimeId: "prod", url: "wss://example.test/agent-bridge", token: "old-env-token" });
  expect(transport.start).not.toHaveBeenCalled();
  expect(await next.management.status()).toMatchObject({ source: null, state: "not_configured" });
});

it("blocks redemption on local revision and binding conflicts", async () => {
  const f = await fixture(), service = f.service(), bundle = invitation();
  await expect(service.management.import({ bundle, confirmBinding: true, expectedRevision: 1 })).rejects.toThrow("socket_connection_revision_conflict");
  const other = createSocketConnectionService(f.load("dev"), undefined, undefined, f.probe);
  cleanups.push(other.stop);
  await other.management.import({ bundle, confirmBinding: true, expectedRevision: 0 });
  f.probe.mockClear();
  await expect(service.management.import({ bundle, confirmBinding: true, expectedRevision: 0 })).rejects.toThrow("socket_connection_binding_in_use");
  expect(f.probe).not.toHaveBeenCalled();
});

it("checks the live-work fence before saving a key or redeeming an invitation", async () => {
  const f = await fixture(), bundle = invitation();
  const transport = { start: vi.fn(), pause: vi.fn(async () => {}), stop: vi.fn(async () => {}), getStatus: () => undefined,
    fence: vi.fn(() => { throw new Error("socket_connection_busy"); }) };
  const service = createSocketConnectionService(f.config, transport, undefined, f.probe);
  cleanups.push(service.stop);
  await service.management.import({ bundle: { runtimeId: bundle.runtimeId, agentBridgeUrl: bundle.agentBridgeUrl, runtimeToken: "x".repeat(43) },
    confirmBinding: true, expectedRevision: 0 });
  await expect(service.management.import({ bundle, confirmBinding: true, expectedRevision: 1 })).rejects.toThrow("socket_connection_busy");
  expect(f.probe).not.toHaveBeenCalled();
  expect((await f.store.read())!.connection?.token).toBe("x".repeat(43));
});

it("stops an enrollment waiting for its binding claim without contacting Socket or losing its private intent", async () => {
  const f = await fixture(), bundle = invitation();
  const directory = join(f.config.paths.sharedDir, "socket-connections");
  const lockPath = join(directory, "management.lock");
  const acquire = lockAcquisition.acquireFileLock;
  let releaseLock: (() => Promise<void>) | undefined;
  let signalClaimQueued!: () => void;
  const claimQueued = new Promise<void>(resolve => { signalClaimQueued = resolve; });
  const acquireSpy = vi.spyOn(lockAcquisition, "acquireFileLock").mockImplementation((path, options) => {
    if (path === lockPath && releaseLock) signalClaimQueued();
    return acquire(path, options);
  });
  const transport = { start: vi.fn(), pause: vi.fn(async () => { releaseLock = await acquire(lockPath, {}); }),
    stop: vi.fn(async () => {}), getStatus: () => undefined, fence: () => undefined };
  const service = createSocketConnectionService(f.config, transport, undefined, f.probe);
  cleanups.push(service.stop);
  try {
    const importing = service.management.import({ bundle, confirmBinding: true, expectedRevision: 0 });
    await claimQueued;
    const pending = await f.store.read();
    expect(pending?.connection).toHaveProperty("enrollment.invitationId", bundle.invitationId);
    expect(f.probe).not.toHaveBeenCalled();
    const stopping = service.stop();
    await releaseLock!();
    releaseLock = undefined;
    await importing;
    await stopping;
    expect(f.probe.mock.calls.length).toBe(0);
    expect(transport.start).not.toHaveBeenCalled();
    expect((await readdir(directory)).filter(name => name.endsWith(".claim.json"))).toEqual([]);
    expect(await f.store.read()).toEqual(pending);
    const keyFile = (await readdir(directory)).find(name => name.endsWith(".key.json"))!;
    if (process.platform !== "win32") expect((await lstat(join(directory, keyFile))).mode & 0o077).toBe(0);
  } finally {
    await releaseLock?.();
    acquireSpy.mockRestore();
  }
});

it("retains pending notifications and their cursor across token migration and restart", async () => {
  const f = await fixture(), bundle = invitation(), service = f.service();
  const token = "x".repeat(43);
  await service.management.import({ bundle: { runtimeId: bundle.runtimeId, agentBridgeUrl: bundle.agentBridgeUrl, runtimeToken: token },
    confirmBinding: true, expectedRevision: 0 });
  const prior = createAgentNotificationJournal(f.config.paths.runtimeDir, [bundle.agentBridgeUrl, bundle.runtimeId, token]);
  const before = { version: 1 as const, activatedAt: 1000, cursor: { attention: [], waits: [] },
    pending: { cursor: { attention: [{ agentId: "agent-1", messages: 1, traces: 0 }], waits: [] },
      entries: [{ eventId: "a".repeat(64), targetAgentId: "agent-1", missionId: "mission-1", reason: "reply" as const,
        createdAt: 1001, expiresAt: Date.now() + 60_000, output: "Pending reply" }] } };
  await prior.write(before);
  await service.management.import({ bundle, confirmBinding: true, expectedRevision: 1 });
  await service.stop();
  const restarted = f.service();
  await restarted.recover();
  const connection = (await f.store.read())!.connection! as RuntimeKeyConnection;
  expect(connection.notificationJournalId).toMatch(/^[a-f0-9]{64}$/);
  const next = createAgentNotificationJournal(f.config.paths.runtimeDir, [connection.url, connection.runtimeId, connection.identity.keyId], Date.now, connection.notificationJournalId);
  expect(await next.read()).toEqual(before);
});

it("repairs the legacy tombstone after interruption and never redeems while its write fails", async () => {
  const f = await fixture(), first = f.service();
  f.probe.mockRejectedValueOnce(new Error("socket_connection_enrollment_unknown"));
  await first.management.import({ bundle: invitation(), confirmBinding: true, expectedRevision: 0 });
  await first.stop();
  const dir = join(f.config.paths.sharedDir, "socket-connections");
  const key = createHash("sha256").update(JSON.stringify([f.config.runtimeId, resolve(f.config.paths.runtimeDir)])).digest("hex");
  const barrier = join(dir, key + ".json");
  await rm(barrier);
  await mkdir(barrier, { mode: 0o700 });
  const recovered = f.service();
  await expect(recovered.recover()).rejects.toBeDefined();
  expect(f.probe).toHaveBeenCalledTimes(1);
  await rm(barrier, { recursive: true });
  await recovered.recover();
  expect(f.probe).toHaveBeenCalledTimes(2);
  expect(JSON.parse(await readFile(barrier, "utf8"))).toMatchObject({ enabled: false, connection: null });
});

it("leaves unrelated legacy environments usable alongside a key enrollment", async () => {
  const f = await fixture(), service = f.service();
  await service.management.import({ bundle: invitation(), confirmBinding: true, expectedRevision: 0 });
  const other = createSocketConnectionService(f.load("dev"));
  cleanups.push(other.stop);
  await expect(other.management.import({ bundle: { runtimeId: "dev", agentBridgeUrl: "wss://example.test/agent-bridge", runtimeToken: "y".repeat(43) }, expectedRevision: 0 }))
    .resolves.toMatchObject({ source: "managed", remoteRuntimeId: "dev" });
  const dir = join(f.config.paths.sharedDir, "socket-connections");
  // This is the historical reader's file selection: it never sees the key record.
  for (const name of (await readdir(dir)).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
    const record = JSON.parse(await readFile(join(dir, name), "utf8"));
    expect(record.version).toBe(1);
    expect(record.connection?.identity).toBeUndefined();
  }
});

it("rejects malformed enrollment bundles without leaking or generating identity", () => {
  const bundle = invitation();
  expect(readRuntimeEnrollmentBundle(bundle)).toEqual(bundle);
  for (const value of [{ ...bundle, extra: true }, { ...bundle, version: 2 }, { ...bundle, agentBridgeUrl: "ws://example.test/agent-bridge" },
    { ...bundle, invitationCode: "short" }, { ...bundle, agentBridgeUrl: "wss://example.test/agent-bridge?token=secret" }]) {
    expect(() => readRuntimeEnrollmentBundle(value)).toThrow("socket_connection_bundle_invalid");
  }
});
