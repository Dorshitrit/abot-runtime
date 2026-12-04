import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { beginConnect, completeConnect, disconnect, inspectConnection, readConnectionIdentity, withConnection } from "../account/connection.cjs";
import { acceptHomeReadApproval, findHomeApproval, saveReadApproval, useReadApproval } from "../account/read-approvals.cjs";

let root: string;
let dir: string;
const credentials = { clientId: "owned-client", clientSecret: "fixture-secret", refreshToken: "fixture-token" };
const modulePath = fileURLToPath(new URL("../account/connection.cjs", import.meta.url));
if (process.platform === "win32") vi.setConfig({ testTimeout: 30000 });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gmail-connection-test-"));
  dir = join(root, ".runtime", "gmail-connection");
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

async function connect() {
  await completeConnect(root, await beginConnect(root), credentials);
  const account = await inspectConnection(root);
  if (!account.connected) throw new Error("expected a connected account");
  return account.identity;
}

test("status and disconnect leave a never-connected installation untouched", async () => {
  expect(readConnectionIdentity(root)).toBeUndefined();
  expect(await inspectConnection(root)).toEqual({ connected: false });
  await disconnect(root);
  expect(readdirSync(root)).toEqual([]);
});

test("a Home approval remains bound to its original challenge until Home consumes the chosen response once", async () => {
  const identity = await connect();
  const signal = new AbortController().signal;
  const record = { channel: "home", target: "inbox", operation: "search_threads", args: { query: "in:inbox" },
    prompt: { options: ["ALLOW_ONCE"] }, requestState: "first" };
  const ref = await saveReadApproval(root, identity, record, signal);
  expect(await saveReadApproval(root, identity, { ...record, requestState: "second" }, signal)).toBe(ref);
  await expect(saveReadApproval(root, identity, { ...record, args: { query: "different" } }, signal))
    .rejects.toThrow("gmail_approval_unavailable");
  expect(await findHomeApproval(root, identity, "inbox")).toEqual({ ref, record });
  await expect(acceptHomeReadApproval(root, identity, ref, "ALLOW_TOOL_ALWAYS", () => false))
    .rejects.toThrow("gmail_approval_unavailable");
  const accepts = await Promise.allSettled([1, 2].map(() =>
    acceptHomeReadApproval(root, identity, ref, "ALLOW_ONCE", value => !!value)));
  expect(accepts.filter(item => item.status === "fulfilled")).toHaveLength(1);
  expect(await findHomeApproval(root, identity, "inbox")).toEqual({ ref, record, approvedChoice: "ALLOW_ONCE" });
  await expect(useReadApproval(root, identity, ref, "home", true, () => true, "ALLOW_TOOL_ALWAYS"))
    .rejects.toThrow("gmail_approval_unavailable");
  const consume = () => useReadApproval(root, identity, ref, "home", true, () => true, "ALLOW_ONCE");
  expect(await consume()).toEqual(record);
  await expect(consume()).rejects.toThrow("gmail_approval_unavailable");
  expect(await findHomeApproval(root, identity, "inbox")).toBeUndefined();
});

test("read-only approval checks preserve expired records until a mutation prunes them and account switches retire pending calls", async () => {
  const identity = await connect();
  const record = { channel: "chat", target: "gmail_search" };
  const save = () => saveReadApproval(root, identity, record, new AbortController().signal);
  const first = await save();
  const path = join(dir, "approval-chat-" + identity + "-" + first + ".json");
  utimesSync(path, new Date(0), new Date(0));
  await expect(useReadApproval(root, identity, first, "chat", false, () => true)).rejects.toThrow("gmail_approval_unavailable");
  expect(existsSync(path)).toBe(true);
  const second = await save();
  expect(existsSync(path)).toBe(false);
  const nextIdentity = await connect();
  expect(readdirSync(dir).some(name => name.startsWith("approval-"))).toBe(false);
  await expect(useReadApproval(root, nextIdentity, second, "chat", true, () => true)).rejects.toThrow("gmail_approval_unavailable");
});

test("catalog identity only reads the marker, and damaged credentials still block account use", async () => {
  const identity = await connect();
  writeFileSync(join(dir, "credentials-" + identity + ".json"), "invalid credentials");
  expect(readConnectionIdentity(root)).toBe(identity);
  await expect(inspectConnection(root)).rejects.toThrow("gmail_private_storage_unavailable");
  const callback = vi.fn();
  await expect(withConnection(root, identity, undefined, callback)).rejects.toThrow("gmail_private_storage_unavailable");
  expect(callback).not.toHaveBeenCalled();
  await disconnect(root);
  expect(readConnectionIdentity(root)).toBeUndefined();
});

test("only the newest attempt can connect, once; reconnect keeps the old identity until commit", async () => {
  const identity = await connect();
  const first = await beginConnect(root);
  const second = await beginConnect(root);
  await expect(completeConnect(root, first, credentials)).rejects.toThrow("gmail_connection_changed");
  expect(await inspectConnection(root)).toEqual({ connected: true, identity });
  await completeConnect(root, second, credentials);
  await expect(completeConnect(root, second, credentials)).rejects.toThrow("gmail_connection_changed");
  const run = () => { throw new Error("a stale handler ran"); };
  await expect(withConnection(root, identity, undefined, run)).rejects.toThrow("gmail_connection_changed");
  expect(readdirSync(dir).filter(name => name.startsWith("credentials-"))).toHaveLength(1);
});

test("disconnect cancels pending OAuth and forgets active credentials even when completion races", async () => {
  await connect();
  const attempt = await beginConnect(root);
  const [, off] = await Promise.allSettled([completeConnect(root, attempt, credentials), disconnect(root)]);
  expect(off.status).toBe("fulfilled");
  expect(await inspectConnection(root)).toEqual({ connected: false });
  await expect(completeConnect(root, attempt, credentials)).rejects.toThrow("gmail_connection_changed");
  expect(readdirSync(dir)).toEqual(["state.json"]);
  expect(readFileSync(join(dir, "state.json"), "utf8")).not.toContain(credentials.refreshToken);
});

test("concurrent attempts get distinct ids and exactly one may commit", async () => {
  const attempts = await Promise.all(Array.from({ length: 3 }, () => beginConnect(root)));
  expect(new Set(attempts).size).toBe(3);
  const settled = await Promise.allSettled(attempts.map(id => completeConnect(root, id, credentials)));
  expect(settled.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(await inspectConnection(root)).toMatchObject({ connected: true });
});

test("a writer crash leaves a reclaimable lock and unpublished credentials are removed", async () => {
  await beginConnect(root);
  const lock = join(dir, "mutation.lock");
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  expect(child.status).toBe(0);
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(join(lock, child.stdout + "-a1536f97-c223-4726-843b-dfa5d5b74a88"), "", { mode: 0o600 });
  const orphan = join(dir, "credentials-a1536f97-c223-4726-843b-dfa5d5b74a88.json");
  writeFileSync(orphan, JSON.stringify(credentials), { mode: 0o600 });
  await disconnect(root);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expect(await inspectConnection(root)).toEqual({ connected: false });
});

test("binds dispatch to the identity, and a different process disconnects an uncooperative in-flight request", async () => {
  const identity = await connect();
  let dispatch!: () => void;
  const started = new Promise<void>(resolve => { dispatch = resolve; });
  let finish!: (result: string) => void;
  let boundSignal!: AbortSignal;
  const inFlight = withConnection(root, identity, undefined, async (value, signal, assertCurrent) => {
    expect(value).toEqual(credentials);
    assertCurrent();
    boundSignal = signal;
    dispatch();
    return new Promise<string>(resolve => { finish = resolve; });
  });
  await started;
  const child = spawnSync(process.execPath, ["-e",
    "require(process.argv[1]).disconnect(process.argv[2]).catch(() => process.exitCode = 1)",
    modulePath, root], { encoding: "utf8", timeout: 15000 });
  expect(child.status).toBe(0);
  expect(child.stdout + child.stderr).toBe("");
  await expect(inFlight).rejects.toThrow("gmail_connection_changed");
  expect(boundSignal.aborted).toBe(true);
  finish("late mail");
}, 30000);

test("a result settled immediately after a disconnect is withheld before watcher delivery", async () => {
  const identity = await connect();
  await expect(withConnection(root, identity, undefined, async () => {
    await disconnect(root);
    return "late mail";
  })).rejects.toThrow("gmail_connection_changed");
});

test("inspecting the identity exposes no credentials; only the active account file contains them", async () => {
  const identity = await connect();
  expect(await inspectConnection(root)).toEqual({ connected: true, identity });
  const path = join(dir, "credentials-" + identity + ".json");
  if (process.platform !== "win32") {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  }
  expect(readFileSync(join(dir, "state.json"), "utf8")).not.toContain(credentials.refreshToken);
  await disconnect(root);
  expect(existsSync(path)).toBe(false);
});

test.skipIf(process.platform === "win32")("rejects public credentials and linked storage", async () => {
  const identity = await connect();
  const path = join(dir, "credentials-" + identity + ".json");
  chmodSync(path, 0o644);
  await expect(inspectConnection(root)).rejects.toThrow("gmail_private_storage_unavailable");
  rmSync(path);
  const alternate = join(root, "untrusted");
  writeFileSync(alternate, JSON.stringify(credentials), { mode: 0o600 });
  symlinkSync(alternate, path);
  await expect(inspectConnection(root)).rejects.toThrow("gmail_private_storage_unavailable");
  rmSync(dir, { recursive: true });
  mkdirSync(join(root, "alternate"), { mode: 0o700 });
  symlinkSync(join(root, "alternate"), dir);
  await expect(beginConnect(root)).rejects.toThrow("gmail_private_storage_unavailable");
  expect(readdirSync(join(root, "alternate"))).toEqual([]);
});

test.skipIf(process.platform !== "win32")("assigns credentials to the Windows user and rejects a subsequently widened DACL", async () => {
  const identity = await connect();
  const path = join(dir, "credentials-" + identity + ".json");
  const ownership = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $acl = [IO.File]::GetAccessControl($env:ABOT_GMAIL_TEST_FILE)
    $sid = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
  `], { env: { ...process.env, ABOT_GMAIL_TEST_FILE: path }, windowsHide: true, timeout: 10000 });
  expect(ownership.status).toBe(0);
  const changed = spawnSync("icacls.exe", [path, "/grant", "*S-1-1-0:R"], { windowsHide: true });
  expect(changed.status).toBe(0);
  await expect(inspectConnection(root)).rejects.toThrow("gmail_private_storage_unavailable");
}, 30000);
