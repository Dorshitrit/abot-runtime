import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import { withWindowsCommandAccess } from "../local-host/windows-command-access.js";
import { verifyWindowsPrivateAccess } from "../local-host/windows-private-access.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const runFile = promisify(execFile);
const fixtures: string[] = [];

afterEach(async () => {
  vi.mocked(spawn).mockClear();
  for (const root of fixtures.splice(0)) await rm(root, { recursive: true, force: true });
});

async function privateRoot() {
  const root = await mkdtemp(join(tmpdir(), "abot-command-acl-"));
  fixtures.push(root);
  await verifyWindowsPrivateAccess(root, true);
  vi.mocked(spawn).mockClear();
  return root;
}

function verificationWorkers() {
  return vi.mocked(spawn).mock.calls.flatMap(([file], index) => {
    if (basename(file).toLowerCase() !== "powershell.exe") return [];
    return [vi.mocked(spawn).mock.results[index].value!];
  });
}

describe.skipIf(process.platform !== "win32")("per-command Windows ACL verification", () => {
  test("checks the current DACL of each literal path on the same worker", async () => {
    const root = await privateRoot();
    const directory = join(root, "בדיקה ' $(&) [1]");
    await mkdir(directory);
    const junction = join(root, "directory junction");
    await symlink(directory, junction, "junction");
    await withWindowsCommandAccess(async () => {
      await verifyWindowsPrivateAccess(directory, true);
      await expect(verifyWindowsPrivateAccess(junction)).rejects.toMatchObject({ code: 2 });
      await Promise.all([verifyWindowsPrivateAccess(directory), verifyWindowsPrivateAccess(root)]);
      await runFile("icacls.exe", [directory, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { windowsHide: true });
      const checks = await Promise.allSettled([
        verifyWindowsPrivateAccess(directory), verifyWindowsPrivateAccess(root), verifyWindowsPrivateAccess(directory),
      ]);
      expect(checks).toMatchObject([
        { status: "rejected", reason: { code: 4 } }, { status: "fulfilled" }, { status: "rejected", reason: { code: 4 } },
      ]);
    });
    const workers = verificationWorkers();
    expect(workers).toHaveLength(1);
    await vi.waitFor(() => expect(workers[0].exitCode ?? workers[0].signalCode).not.toBeNull());
  }, 20_000);

  test.each(["completion", "abort"] as const)("closes the command's verifier on %s", async ending => {
    const root = await privateRoot();
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const result = await withWindowsCommandAccess(async () => {
      await verifyWindowsPrivateAccess(root);
      return { done: gate.then(() => verifyWindowsPrivateAccess(root)) };
    }, controller.signal, request => request.done);
    const [worker] = verificationWorkers();
    expect(worker.exitCode).toBeNull();
    if (ending === "abort") controller.abort();
    release();
    if (ending === "abort") await expect(result.done).rejects.toThrow();
    else await expect(result.done).resolves.toBeUndefined();
    expect(verificationWorkers()).toHaveLength(1);
    await vi.waitFor(() => expect(worker.exitCode ?? worker.signalCode).not.toBeNull());
  }, 20_000);

  test("a stopped verifier fails subsequent checks in its command", async () => {
    const root = await privateRoot();
    await withWindowsCommandAccess(async () => {
      await verifyWindowsPrivateAccess(root);
      const [worker] = verificationWorkers();
      const closed = once(worker, "close");
      worker.kill();
      await closed;
      await expect(verifyWindowsPrivateAccess(root)).rejects.toThrow();
    });
    expect(verificationWorkers()).toHaveLength(1);
  }, 20_000);

  test("concurrent commands own separate workers and nested checks use their caller's worker", async () => {
    const root = await privateRoot();
    await Promise.all([0, 1].map(() => withWindowsCommandAccess(async () => {
      await verifyWindowsPrivateAccess(root);
      await Promise.resolve().then(() => verifyWindowsPrivateAccess(root));
    })));
    const workers = verificationWorkers();
    expect(workers).toHaveLength(2);
    expect(new Set(workers.map(worker => worker.pid)).size).toBe(2);
    await vi.waitFor(() => {
      for (const worker of workers) expect(worker.exitCode ?? worker.signalCode).not.toBeNull();
    });
  }, 20_000);
});
