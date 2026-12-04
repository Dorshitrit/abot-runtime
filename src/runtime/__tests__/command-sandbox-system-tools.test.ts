import type { Stats } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { beforeEach, expect, test, vi } from "vitest";
import { mountedExecutable, systemDirectoryTree } from "../command-sandbox/linux/tools.js";
import { discoverCoreutilsAliases } from "../command-sandbox/linux/coreutils.js";
import { coreutilsAlias, linuxSystemRoots } from "../command-sandbox/linux/plan.js";

vi.mock("node:fs/promises", () => ({ lstat: vi.fn(), readdir: vi.fn(), readlink: vi.fn(), realpath: vi.fn() }));
type Entry = { kind: "directory" | "file" | "link"; uid?: number; mode?: number; target?: string; actual?: string };
const entries = new Map<string, Entry>();
const coreutils = "/usr/lib/cargo/bin/coreutils";
const ancestors = ["/", "/usr", "/usr/lib", "/usr/lib/cargo", "/usr/lib/cargo/bin", coreutils];
function entryAt(path: unknown): Entry {
  const entry = entries.get(String(path));
  if (!entry) throw Object.assign(new Error("missing fixture entry"), { code: "ENOENT" });
  return entry;
}
beforeEach(() => {
  vi.resetAllMocks(); entries.clear();
  for (const path of [...ancestors, "/usr/bin"]) entries.set(path, { kind: "directory" });
  for (const name of ["env", "cat", "ls", "[", "rustonly"]) {
    entries.set("/usr/bin/" + name, { kind: "link", target: "../lib/cargo/bin/coreutils/" + name });
    entries.set(coreutils + "/" + name, { kind: "file" });
    if (name !== "rustonly") entries.set("/usr/bin/gnu" + name, { kind: "file" });
  }
  vi.mocked(readdir).mockResolvedValue(["env", "cat", "ls", "[", "rustonly"] as never);
  vi.mocked(lstat).mockImplementation(async path => {
    const entry = entryAt(path);
    return { uid: entry.uid ?? 0, mode: entry.mode ?? 0o755,
      isDirectory: () => entry.kind === "directory", isFile: () => entry.kind === "file", isSymbolicLink: () => entry.kind === "link" } as Stats;
  });
  vi.mocked(realpath).mockImplementation(async path => entryAt(path).actual ?? String(path));
  vi.mocked(readlink).mockImplementation(async path => entryAt(path).target!);
});

test("checks every intermediate ancestor of the deeper package root before accepting it", async () => {
  await systemDirectoryTree(coreutils);
  expect(vi.mocked(lstat).mock.calls.map(([path]) => path)).toEqual(ancestors);
  expect(vi.mocked(realpath).mock.calls.map(([path]) => path)).toEqual(ancestors);
});

test.each(["/usr/lib/cargo", "/usr/lib/cargo/bin"])("rejects untrusted intermediate directory %s", async path => {
  for (const entry of [
    { kind: "directory", mode: 0o777 }, { kind: "directory", uid: 1000 },
    { kind: "link", actual: "/outside-package" },
  ] satisfies Entry[]) {
    entries.set(path, entry);
    await expect(systemDirectoryTree(coreutils)).rejects.toThrow("sandbox_linux_system_tools_untrusted");
  }
});

test("an absent optional package preserves ENOENT so older Linux installations can omit it", async () => {
  entries.delete("/usr/lib/cargo");
  await expect(systemDirectoryTree(coreutils)).rejects.toMatchObject({ code: "ENOENT" });
});

test("resolves env through the same synthetic alias used by the readonly view", async () => {
  const roots = linuxSystemRoots("x64").required;
  await expect(mountedExecutable("/usr/bin/env", roots)).rejects.toThrow("sandbox_linux_tool_outside_guest");
  const aliases = await discoverCoreutilsAliases();
  expect(aliases).toEqual(["[", "cat", "env", "ls"]);
  await expect(mountedExecutable("/usr/bin/env", roots, aliases)).resolves.toBeUndefined();
  expect(vi.mocked(lstat)).toHaveBeenCalledWith("/usr/bin/gnuenv");
  entries.set("/usr/bin/gnuenv", { kind: "link", target: "/usr/local/private-env" });
  await expect(mountedExecutable("/usr/bin/env", roots, aliases)).rejects.toThrow("sandbox_linux_tool_outside_guest");
});

test("leaves classic GNU layouts unchanged and does not inspect the absent Rust package", async () => {
  entries.set("/usr/bin/env", { kind: "file" });
  entries.delete("/usr/lib/cargo");
  await expect(discoverCoreutilsAliases()).resolves.toEqual([]);
  expect(readdir).not.toHaveBeenCalled();
  await expect(mountedExecutable("/usr/bin/env", linuxSystemRoots("x64").required)).resolves.toBeUndefined();
});

test("ignores unsafe names and vendor files without the exact installed command link", async () => {
  vi.mocked(readdir).mockResolvedValue(["env", "cat", "ls", "../escape", "/tmp/env", "name with spaces", "odd"] as never);
  entries.set(coreutils + "/odd", { kind: "file" });
  entries.set("/usr/bin/gnuodd", { kind: "file" });
  entries.set("/usr/bin/odd", { kind: "link", target: "../lib/other/odd" });
  await expect(discoverCoreutilsAliases()).resolves.toEqual(["cat", "env", "ls"]);
  for (const name of ["../escape", "/tmp/env", "a/b", ".", "..", "ENV", "a".repeat(65)]) expect(coreutilsAlias(name)).toBeUndefined();
  expect(coreutilsAlias("[")?.source).toBe("/usr/bin/gnu[");
});

test.each(["env", "cat", "ls"])("requires the GNU counterpart for essential command %s", async name => {
  entries.delete("/usr/bin/gnu" + name);
  await expect(discoverCoreutilsAliases()).rejects.toThrow("sandbox_linux_coreutils_layout_unsupported");
});

test.each(["/usr/bin/gnuenv", coreutils + "/env"])("rejects an untrusted executable at %s", async path => {
  for (const entry of [
    { kind: "file", uid: 1000 }, { kind: "file", mode: 0o777 }, { kind: "file", mode: 0o4755 },
    { kind: "file", mode: 0o644 }, { kind: "link", actual: "/elsewhere" },
  ] satisfies Entry[]) {
    entries.set(path, entry);
    await expect(discoverCoreutilsAliases()).rejects.toThrow("sandbox_linux_system_tools_untrusted");
  }
});

test("rejects a foreign command symlink and writable vendor ancestry", async () => {
  entries.set("/usr/bin/env", { kind: "link", uid: 1000, target: "../lib/cargo/bin/coreutils/env" });
  await expect(discoverCoreutilsAliases()).rejects.toThrow("sandbox_linux_system_tools_untrusted");
  entries.set("/usr/bin/env", { kind: "link", target: "../lib/cargo/bin/coreutils/env" });
  entries.set("/usr/lib/cargo", { kind: "directory", mode: 0o777 });
  await expect(discoverCoreutilsAliases()).rejects.toThrow("sandbox_linux_system_tools_untrusted");
});

test("bounds the installed vendor inventory before inspecting its payloads", async () => {
  vi.mocked(readdir).mockResolvedValue(Array(257).fill("env") as never);
  await expect(discoverCoreutilsAliases()).rejects.toThrow("sandbox_linux_coreutils_layout_unsupported");
  expect(lstat).not.toHaveBeenCalledWith(coreutils + "/env");
});
