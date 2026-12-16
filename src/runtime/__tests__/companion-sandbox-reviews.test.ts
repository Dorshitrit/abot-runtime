import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { lstat, mkdtemp, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HostConnection } from "../../computer-access/companion/connection.js";
import { HostPairingStore } from "../../computer-access/companion/pairing-store.js";
import { ensurePrivateRuntimeDirectory } from "../local-host/private-directory.js";
import { executeHostOperation, readHostStatus } from "../../computer-access/companion/broker-client.js";
import { pairedSandboxDirectories } from "../../computer-access/companion/command-sandbox.js";
import { assertNativeOperationTarget, readNativeServerMessage } from "../../computer-access/companion/native-messages.js";
import { isHostOperation, type HostStatus } from "../../computer-access/companion/protocol.js";
import { connectCompanionSandboxReviews } from "../../computer-access/companion/sandbox-review-client.js";
import { COMPANION_SANDBOX_REVIEW_CAPABILITY, maxReviewPatchBytes, reviewChunkBytes } from "../../computer-access/companion/sandbox-review-protocol.js";
import { CompanionSandboxReviewSession } from "../../computer-access/companion/sandbox-review-session.js";
import { brokerResultBudget } from "../../computer-access/companion/broker-result-budget.js";
import { createNativeResultBudget } from "../../computer-access/companion/native-result-budget.js";
import { attachHostEvidence } from "../../computer-access/host-evidence.js";
import { withSavedProposal, reviewRoot } from "../command-sandbox/review/persistence.js";
import { downloadSandboxPatch } from "../command-sandbox/review/store.js";
import { capturedIdentity } from "../command-sandbox/workspace/contracts.js";

vi.mock("../../computer-access/companion/broker-client.js", () => ({executeHostOperation: vi.fn(), readHostStatus: vi.fn()}));
vi.setConfig({testTimeout: process.platform === "win32" ? 120_000 : 5_000});
const pair = randomUUID(), other = randomUUID(), connectionId = randomUUID(), identity = {
  os: "macos" as const, name: "Companion", homeDir: "/test/home", user: "fixture",
};
let scratch: string, directory: string, status: HostStatus, session: CompanionSandboxReviewSession;
const wire = vi.mocked(executeHostOperation);
const binding = {hostId: pair, connectionId};
async function deliver(...[rootDir, input]: Parameters<typeof executeHostOperation>) {
  expect(rootDir).toBe(directory);
  if (input.hostId !== status.hostId || input.connectionId !== status.connectionId) throw new Error("No current connection");
  const id = randomUUID();
  const message = readNativeServerMessage(JSON.stringify({type: "execute", id, hostId: input.hostId,
    params: input.params, operation: input.operation}));
  if (message.type !== "execute" || message.operation !== "sandbox_review") throw new Error("Expected review operation");
  assertNativeOperationTarget(message, identity.os);
  const result = await session.handle(message.params, {abortSignal: input.abortSignal});
  expect(createNativeResultBudget(id).assess(result).fits).toBe(true);
  const enveloped = attachHostEvidence(result, input.hostId, identity, message.operation);
  expect(brokerResultBudget.assess(enveloped).fits).toBe(true);
  return enveloped;
}
beforeEach(async () => {
  vi.clearAllMocks();
  scratch = await realpath(await mkdtemp(join(tmpdir(), "abot-companion-reviews-")));
  directory = join(scratch, "native");
  await ensurePrivateRuntimeDirectory(directory);
  status = {paired: true, connected: true, hostId: pair, connectionId, identity, capabilities: [COMPANION_SANDBOX_REVIEW_CAPABILITY]};
  vi.mocked(readHostStatus).mockImplementation(async () => status);
  session = new CompanionSandboxReviewSession(directory, () => status.hostId);
  wire.mockImplementation(deliver);
});
afterEach(async () => { session.close(); await rm(scratch, {recursive: true, force: true}); });

// Persist using the original on-disk (v1) format, before any client or transfer exists.
async function stored(hostId: string, content: string, foreignRoot?: string) {
  const {workspace, stateDir} = await pairedSandboxDirectories(directory, hostId, true);
  const sourceRoot = foreignRoot ?? workspace;
  const rootIdentity = capturedIdentity(await lstat(sourceRoot, {bigint: true}));
  const root = await reviewRoot(stateDir, true);
  const id = await withSavedProposal(root, {version: 1, nonce: randomUUID(), createdAt: new Date().toISOString(), sourceRoot, rootIdentity,
    files: [{path: "folder/שלום.txt", before: null, after: content, executable: false, parent: null, original: null}]}, async value => value);
  return {id, stateDir, workspace};
}

test("lists preserved paired proposals, transfers an exact patch across bounded envelopes and discards only after acknowledgement", async () => {
  const {id, stateDir, workspace} = await stored(pair, "sample 🚀\r\n".repeat(30_000) + "last");
  const existingPatch = Buffer.from(await downloadSandboxPatch(stateDir, id));
  expect(existingPatch.length).toBeGreaterThan(3 * reviewChunkBytes);
  const client = await connectCompanionSandboxReviews(directory, binding);
  const summaries = await client.list();
  expect(summaries).toEqual([{id, createdAt: expect.any(String), fileCount: 1}]);
  expect(await client.download(id)).toEqual(existingPatch);
  expect(session.hasTransfer()).toBe(false);
  expect(await readdir(workspace)).toEqual([]);
  expect(wire.mock.calls.filter(([, input]) => input.params.action === "chunk").length).toBeGreaterThan(3);
  expect(wire.mock.calls.every(([, input]) => input.hostId === pair && input.connectionId === connectionId)).toBe(true);
  await client.discard(id);
  expect(await client.list()).toEqual([]);
  expect(await readdir(workspace)).toEqual([]);
});

test("rejects missing/changed connectivity and older capability, and cannot list/read/delete proposals from a different pairing or source", async () => {
  const local = await stored(pair, "private fixture A");
  const remote = await stored(other, "private fixture B");
  const misplaced = await stored(pair, "fixture stored under different source", remote.workspace);
  const client = await connectCompanionSandboxReviews(directory);
  expect((await client.list()).map(item => item.id)).toEqual([local.id]);
  for (const foreign of [remote.id, misplaced.id]) {
    await expect(client.download(foreign)).rejects.toThrow("companion_review_unavailable");
    await expect(client.discard(foreign)).rejects.toThrow("companion_review_unavailable");
  }
  await expect(connectCompanionSandboxReviews(directory, {...binding, connectionId: randomUUID()})).rejects.toThrow("companion_review_connection_changed");
  status = {...status, hostId: other, connected: true, connectionId: randomUUID()};
  expect((await (await connectCompanionSandboxReviews(directory)).list()).map(item => item.id)).toEqual([remote.id]);
  await expect(connectCompanionSandboxReviews(directory, binding)).rejects.toThrow("companion_review_connection_changed");
  status = {...status, capabilities: []};
  await expect(connectCompanionSandboxReviews(directory)).rejects.toThrow("companion_review_update_required");
  status = {paired: false, connected: false};
  await expect(connectCompanionSandboxReviews(directory)).rejects.toThrow("companion_review_disconnected");
  expect(await downloadSandboxPatch(local.stateDir, misplaced.id)).toContain("fixture stored under different source");
});

test("rejects paths, apply actions, malformed byte replies, oversized claims and unacknowledged discard; interrupted transfers release their buffers", async () => {
  const {id, stateDir} = await stored(pair, "sample");
  const client = await connectCompanionSandboxReviews(directory);
  expect(isHostOperation("sandbox_review")).toBe(false);
  for (const params of [{action: "apply", id}, {action: "discard", id, sourceRoot: directory}, {action: "open", id: "../file"},
    {action: "list", hostId: other}, {action: "chunk", transferId: randomUUID(), offset: -1}])
    expect((await session.handle({target: identity.os, ...params})).ok).toBe(false);
  for (const fault of ["digest", "chunk", "bounds", "abort"]) {
    const cancel = new AbortController();
    wire.mockImplementation(async (...args) => {
      const result = await deliver(...args);
      const action = args[1].params.action;
      if (action === "open" && fault === "bounds") return {...result, data: {...result.data, size: maxReviewPatchBytes + 1}};
      if (action === "open" && fault === "digest") return {...result, data: {...result.data, sha256: "0".repeat(64)}};
      if (action === "open" && fault === "abort") cancel.abort();
      if (action === "chunk" && fault === "chunk") return {...result, data: {...result.data, bytes: "bad"}};
      return result;
    });
    await expect(client.download(id, cancel.signal)).rejects.toThrow();
    expect(session.hasTransfer()).toBe(false);
  }
  wire.mockResolvedValueOnce({ok: true, content: "", producedNewInformation: false, data: {discarded: "wrong"}});
  await expect(client.discard(id)).rejects.toThrow("companion_review_unavailable");
  expect(await downloadSandboxPatch(stateDir, id)).toContain("sample");
});

test("an empty pair has no reviews; a concurrent or closed transfer cannot be reused", async () => {
  const client = await connectCompanionSandboxReviews(directory);
  expect(await client.list()).toEqual([]);
  expect(await readdir(directory)).toEqual([]);
  const {id} = await stored(pair, "sample");
  const open = () => session.handle({target: identity.os, action: "open", id});
  const results = await Promise.all([open(), open()]);
  expect(results.filter(reply => reply.ok)).toHaveLength(1);
  expect(results.find(reply => !reply.ok)?.errorCode).toBe("companion_review_busy");
  const transferId = results.find(reply => reply.ok)?.data?.transferId;
  status = {...status, hostId: other};
  expect((await session.handle({target: identity.os, action: "chunk", transferId, offset: 0})).ok).toBe(false);
  session.close();
  expect(session.hasTransfer()).toBe(false);
  expect((await session.handle({target: identity.os, action: "list"})).ok).toBe(false);
});

test.skipIf(process.platform === "win32")("a link to a different pairing cannot be used as an owner directory", async () => {
  const owned = await stored(pair, "own"), foreign = await stored(other, "other");
  const from = join(directory, "command-sandboxes", pair), to = join(directory, "command-sandboxes", other);
  await rename(from, from + ".old");
  await symlink(to, from, "dir");
  const client = await connectCompanionSandboxReviews(directory);
  await expect(client.list()).rejects.toThrow();
  await expect(client.discard(foreign.id)).rejects.toThrow();
  expect(owned.id).not.toBe(foreign.id);
  expect(await downloadSandboxPatch(foreign.stateDir, foreign.id)).toContain("other");
});

test("the real pairing store and connection issue a new binding on reconnect; a stale discard cannot reach the receiver", async () => {
  const store = new HostPairingStore(scratch);
  const grant = store.consume(store.begin().code, identity);
  const {id} = await stored(grant.hostId, "paired fixture");
  const connection = new HostConnection(store);
  vi.mocked(readHostStatus).mockImplementation(async () => connection.status());
  wire.mockImplementation((_root, input) => connection.execute(input));
  session.close();
  session = new CompanionSandboxReviewSession(directory, () => grant.hostId);

  // Exchange the real handshake and result envelopes in memory, without opening a listener.
  function connect(credential: string) {
    const peer = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      close() { peer.emit("close"); },
      send(text: string) {
        const message = readNativeServerMessage(text);
        if (message.type !== "execute") return;
        assertNativeOperationTarget(message, identity.os);
        void session.handle(message.params).then(result => peer.emit("message",
          JSON.stringify({type: "result", id: message.id, result}), false));
      },
    });
    connection.accept(peer as unknown as WebSocket, credential);
    peer.emit("message", JSON.stringify({type: "hello", version: 1, identity, hostId: grant.hostId,
      capabilities: [COMPANION_SANDBOX_REVIEW_CAPABILITY]}), false);
    return peer;
  }
  connect("invalid-test-credential");
  await expect(connectCompanionSandboxReviews(scratch)).rejects.toThrow("companion_review_disconnected");
  const first = connect(grant.credential);
  const stale = await connectCompanionSandboxReviews(scratch);
  expect((await stale.list()).map(review => review.id)).toEqual([id]);
  first.close();
  const current = connect(grant.credential);
  try {
    await expect(stale.discard(id)).rejects.toThrow("companion_review_unavailable");
    const fresh = await connectCompanionSandboxReviews(scratch);
    expect(stale.connectionId).not.toBe(fresh.connectionId);
    expect((await fresh.list()).map(review => review.id)).toEqual([id]);
    await fresh.discard(id);
    expect(await fresh.list()).toEqual([]);
  } finally {
    current.close();
    connection.close();
  }
});
