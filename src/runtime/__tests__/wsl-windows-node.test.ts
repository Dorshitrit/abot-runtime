import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { privateWindowsNode } from "../command-sandbox/host/wsl-windows-node.js";

const fake = vi.hoisted(() => ({ home: "", download: vi.fn() }));
vi.mock("../command-sandbox/host/process.js", () => ({hostHome: () => fake.home}));
vi.mock("../command-sandbox/host/download.js", () => ({downloadPinnedImage: fake.download}));
vi.mock("../../web-ui/system-host-setup/node-distribution.js", async () => {
  const { createHash } = await import("node:crypto");
  const executableSha256 = createHash("sha256").update("official").digest("hex");
  return { COMPANION_NODE_VERSION: "v24.21.0", COMPANION_NODE_DISTRIBUTIONS: {
    "win-x64": {executableSha256}, "win-arm64": {executableSha256},
  }};
});

let fixture: string;
beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), "windows-engine-"));
  fake.home = join(fixture, "private");
  fake.download.mockReset().mockImplementation((target: string) => writeFile(target, "official", {flag: "wx"}));
});
afterEach(async () => { await rm(fixture, {recursive: true, force: true}); });
const posix = test.skipIf(process.platform === "win32");

posix("observing an unprovisioned owner never creates storage or fetches a binary", async () => {
  await expect(privateWindowsNode("arm64", false)).rejects.toThrow("wsl_windows_node_unavailable");
  expect(await readdir(fixture)).toEqual([]);
  expect(fake.download).not.toHaveBeenCalled();
});

posix("concurrent explicit setups publish only one authenticated executable and subsequent reads need no Store", async () => {
  const store = join(fixture, "node-from-store.exe");
  await writeFile(store, "official");
  const paths = await Promise.all([privateWindowsNode("x64", true, store), privateWindowsNode("x64", true, store)]);
  expect(paths[0]).toBe(paths[1]);
  expect(await readFile(paths[0], "utf8")).toBe("official");
  expect(await readdir(fake.home)).toEqual(["windows-node-v24.21.0-x64"]);
  expect(await privateWindowsNode("x64", false)).toBe(paths[0]);
  expect(fake.download).not.toHaveBeenCalled();
});

posix("a different Store build uses only the pinned upstream architecture on explicit setup", async () => {
  const store = join(fixture, "other-release.exe");
  await writeFile(store, "future-version");
  await privateWindowsNode("arm64", true, store);
  expect(fake.download).toHaveBeenCalledExactlyOnceWith(expect.any(String), "https://nodejs.org/dist/v24.21.0/win-arm64/node.exe",
    createHash("sha256").update("official").digest("hex"), expect.any(Number), ["nodejs.org"]);
});

posix("a bad transfer never publishes an engine and removes its own staging directory", async () => {
  fake.download.mockImplementation((target: string) => writeFile(target, "incorrect"));
  await expect(privateWindowsNode("x64", true)).rejects.toThrow("guest_image_invalid");
  expect(await readdir(fake.home)).toEqual([]);
});
posix.each(["content", "mode", "hardlink", "symlink", "extra-dll"] as const)("refuses a changed cache (%s) without repair or execution", async kind => {
  const exe = await privateWindowsNode("x64", true);
  fake.download.mockClear();
  if (kind === "content") { await chmod(exe, 0o700); await writeFile(exe, "changed"); await chmod(exe, 0o500); }
  if (kind === "mode") await chmod(exe, 0o777);
  if (kind === "hardlink") await link(exe, join(fixture, "other"));
  if (kind === "symlink") { await rm(exe); await symlink(join(fixture, "outside"), exe); }
  if (kind === "extra-dll") await mkdir(join(exe, "..", "untrusted.dll"));
  await expect(privateWindowsNode("x64", true)).rejects.toThrow();
  expect(fake.download).not.toHaveBeenCalled();
});
