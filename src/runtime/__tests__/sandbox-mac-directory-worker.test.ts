import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { AUTHORITY_MESSAGE_LIMIT } from "../../shared/directory-authority/protocol.js";
import { capturedIdentity } from "../command-sandbox/workspace/contracts.js";
import { createMacDirectoryWorker } from "../command-sandbox/workspace/mac-directory-worker.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
const posixTest = test.skipIf(process.platform === "win32");
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "abot-workspace-worker-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}
const identity = async (path: string) => capturedIdentity(await stat(path, { bigint: true }));
function reader<I, R>(task: (input: I) => Promise<R>, signal = new AbortController().signal) {
  const worker = createMacDirectoryWorker(task, signal);
  cleanup.push(worker.close);
  return worker;
}

posixTest("uses one child for multiple admitted directories and reads the current bytes each time", async () => {
  const root = await fixture();
  const other = join(root, "nested");
  await mkdir(other);
  await writeFile(join(root, "value"), "first");
  await writeFile(join(other, "value"), "nested");
  const cwd = process.cwd();
  vi.stubEnv("NODE_PATH", root);
  vi.stubEnv("NODE_OPTIONS", "--require ./untrusted.cjs");
  const worker = reader(async (name: string) => ({
    text: await require("node:fs/promises").readFile(name, "utf8") as string, pid: process.pid,
    nodePath: process.env.NODE_PATH ?? null, options: process.env.NODE_OPTIONS ?? null,
  }));
  const first = await worker.run(root, await identity(root), "value");
  const second = await worker.run(other, await identity(other), "value");
  await writeFile(join(root, "value"), "edited");
  const third = await worker.run(root, await identity(root), "value");
  expect(first.pid).not.toBe(process.pid);
  expect([second.pid, third.pid]).toEqual([first.pid, first.pid]);
  expect([first.text, second.text, third.text]).toEqual(["first", "nested", "edited"]);
  expect([first.nodePath, first.options]).toEqual([null, null]);
  expect(process.cwd()).toBe(cwd);
});

posixTest("rejects replacement before accessing a later directory", async () => {
  const root = await fixture();
  const target = join(root, "target");
  await mkdir(target);
  const expected = await identity(target);
  await rename(target, join(root, "moved"));
  await mkdir(target);
  const worker = reader(async () => { await require("node:fs/promises").writeFile("entered", "yes"); });
  await expect(worker.run(target, expected, null)).rejects.toThrow("sandbox_workspace_changed");
  await expect(readFile(join(target, "entered"))).rejects.toMatchObject({ code: "ENOENT" });
});

posixTest("accepts a new sibling while the worker is using the same directory", async () => {
  const root = await fixture();
  const worker = reader(async () => {
    require("node:fs").writeFileSync("sibling", "new");
    return "ok";
  });
  await expect(worker.run(root, await identity(root), null)).resolves.toBe("ok");
  expect(await readFile(join(root, "sibling"), "utf8")).toBe("new");
});

posixTest("aborts a pending read and closes an interrupted child", async () => {
  const root = await fixture();
  const abort = new AbortController();
  const worker = reader(async () => new Promise<void>(() => {}), abort.signal);
  const expected = await identity(root);
  const interrupted = worker.run(root, expected, null);
  await expect(worker.run(root, expected, null)).rejects.toThrow("sandbox_workspace_directory_unavailable");
  abort.abort();
  await expect(interrupted).rejects.toThrow("sandbox_workspace_aborted");
  await worker.close();
});

posixTest("bounds the bridge and rejects a child that exits between request and response", async () => {
  const root = await fixture();
  const expected = await identity(root);
  const worker = reader(async (length: number) => "x".repeat(length));
  await expect(worker.run(root, expected, AUTHORITY_MESSAGE_LIMIT)).rejects.toThrow("directory_authority_result_too_large");
  const exiting = reader(async () => { process.exit(1); });
  await expect(exiting.run(root, expected, null)).rejects.toThrow("sandbox_workspace_directory_unavailable");
});
