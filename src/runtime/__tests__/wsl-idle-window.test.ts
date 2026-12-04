import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { wslIdleWindowProgram } from "../command-sandbox/host/wsl-idle-window.js";

const linuxTest = test.skipIf(process.platform !== "linux");
const identity = "a".repeat(64);
const markerDigest = createHash("sha256").update(identity + "\n").digest("hex");
const roots: string[] = [];
const children = new Set<ChildProcess>();

afterEach(async () => {
  for (const child of children) child.kill();
  await Promise.all(roots.splice(0).map(root => rm(root, {recursive: true, force: true})));
});

async function fixture() {
  const uid = String(process.getuid!());
  const root = await mkdtemp("/dev/shm/abot-idle-test-");
  roots.push(root);
  const runtime = join(root, uid), marker = join(root, "marker");
  await mkdir(runtime, {mode: 0o700});
  await writeFile(marker, identity + "\n", {mode: 0o644});
  await chmod(marker, 0o644);
  // Run the real locks, descriptors and monotonic clock on private tmpfs. Only the
  // fixture maps root ownership and shortens the ten-minute production constant.
  let program = wslIdleWindowProgram
    .replace('"/etc/abot-sandbox-installation"', JSON.stringify(marker))
    .replace('"/run/user"', JSON.stringify(root))
    .replace("confirmation_timeout = 3660", "confirmation_timeout = 0.2")
    .replace("root_uid = 0", "root_uid = " + uid)
    .replace("root_gid = 0", "root_gid = " + process.getgid!())
    .replace("600 * 1_000_000_000", "1_000_000_000");
  if (uid === "0") program = program.replace("0 < uid <=", "0 <= uid <=");
  function start(digest = markerDigest, asUid = uid, confirmation: string | null = "1") {
    const child = spawn("/usr/bin/python3", ["-I", "-c", program, digest, asUid], {stdio: ["pipe", "ignore", "ignore"]});
    child.stdin.on("error", () => {});
    if (confirmation !== null) child.stdin.end(confirmation);
    children.add(child);
    const done = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => { children.delete(child); resolve(code); });
    });
    return {child, done};
  }
  return {start, state: join(runtime, "abot-exec-idle-window"), root, marker, uid, runtime};
}

linuxTest("concurrent completions renew one holder until the last deadline, then allow a new election", async () => {
  const {start, state, marker} = await fixture();
  await chmod(marker, 0o444);
  const first = start();
  const deadline = async () => (await readFile(state)).readBigUInt64BE();
  await vi.waitFor(async () => expect(await deadline()).toBeGreaterThan(0n));
  const original = await deadline();
  await delay(150);
  const refreshedAt = performance.now();
  const renewed = [start(), start(), start()];
  expect(await Promise.all(renewed.map(result => result.done))).toEqual([0, 0, 0]);
  expect(first.child.exitCode).toBeNull();
  expect(await deadline()).toBeGreaterThan(original);
  const finalDeadline = await deadline();
  expect(await first.done).toBe(0);
  expect(performance.now() - refreshedAt).toBeGreaterThanOrEqual(995);
  expect(await deadline()).toBe(finalDeadline);
  const next = start();
  await vi.waitFor(async () => expect(await deadline()).toBeGreaterThan(finalDeadline));
  expect(next.child.exitCode).toBeNull();
  expect(await next.done).toBe(0);
});

linuxTest("a crashed holder drops its election lock without a persistent process or PID", async () => {
  const {start, state} = await fixture();
  const first = start();
  await vi.waitFor(async () => expect(await readFile(state)).toHaveLength(8));
  const previous = (await readFile(state)).readBigUInt64BE();
  first.child.kill("SIGKILL");
  expect(await first.done).toBeNull();
  const next = start();
  await vi.waitFor(async () => expect((await readFile(state)).readBigUInt64BE()).toBeGreaterThan(previous));
  expect(next.child.exitCode).toBeNull();
  expect(await next.done).toBe(0);
});

linuxTest.each(["symlink", "hardlink", "public", "malformed", "future"])(
  "rejects %s deadline state without overwriting it", async problem => {
    const {root, start, state} = await fixture();
    const other = join(root, "other");
    const bytes = problem === "malformed" ? Buffer.from("fixture") : Buffer.alloc(8, problem === "future" ? 255 : 0);
    await writeFile(other, bytes, {mode: 0o600});
    if (problem === "symlink") await symlink(other, state);
    else if (problem === "hardlink") await link(other, state);
    else await writeFile(state, bytes, {mode: problem === "public" ? 0o644 : 0o600});
    if (problem === "public") await chmod(state, 0o644);
    expect(await start().done).toBe(1);
    expect(await readFile(state)).toEqual(bytes);
  },
);

linuxTest("requires the verified identity, UID and private runtime directory before creating state", async () => {
  const {start, state, marker, runtime, uid} = await fixture();
  expect(await start("b".repeat(64)).done).toBe(1);
  expect(await start(markerDigest, "0" + uid).done).toBe(1);
  await chmod(runtime, 0o755);
  expect(await start().done).toBe(1);
  await chmod(runtime, 0o700);
  await chmod(marker, 0o666);
  expect(await start().done).toBe(1);
  await expect(readFile(state)).rejects.toMatchObject({code: "ENOENT"});
});

linuxTest("the absolute boot-clock deadline survives interrupted sleeps", async () => {
  const definitions = wslIdleWindowProgram.split("try:\n    main(*sys.argv[1:])")[0];
  const probe = `
import signal
interrupts = []
signal.signal(signal.SIGALRM, lambda *_: interrupts.append(1))
signal.setitimer(signal.ITIMER_REAL, 0.015, 0.015)
deadline = now() + 150_000_000
wait_until(deadline)
signal.setitimer(signal.ITIMER_REAL, 0)
require(now() >= deadline and len(interrupts) > 1)
`;
  const outcome = spawnSync("/usr/bin/python3", ["-I", "-c", definitions + probe], {timeout: 3000});
  expect(outcome.status).toBe(0);
});

linuxTest.each(["", "0", "11"])("an unconfirmed command cannot create or refresh the window (%j)", async confirmation => {
  const {start, state} = await fixture();
  const pending = start(undefined, undefined, null);
  await expect(readFile(state)).rejects.toMatchObject({code: "ENOENT"});
  pending.child.stdin.end(confirmation);
  expect(await pending.done).toBe(0);
  await expect(readFile(state)).rejects.toMatchObject({code: "ENOENT"});
});

linuxTest("a host that leaves the confirmation pipe open cannot keep the guest indefinitely", async () => {
  const {start, state} = await fixture();
  const pending = start(undefined, undefined, null);
  expect(await pending.done).toBe(0);
  await expect(readFile(state)).rejects.toMatchObject({code: "ENOENT"});
});
