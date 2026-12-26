import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { beforeEach, expect, test, vi } from "vitest";
import { linuxSandboxArgs, linuxSystemRoots } from "../command-sandbox/linux/plan.js";
import { discoverFileMagic } from "../command-sandbox/linux/tools.js";

vi.mock("node:fs/promises", () => ({ lstat: vi.fn(), realpath: vi.fn() }));

const database = "/usr/lib/file/magic.mgc";
const guestDatabase = "/usr/share/misc/magic.mgc";
const request = { command: "file -b note.txt", relativeCwd: ".", timeoutMs: 1000, directory: "/stage/work" };

function fixture(overrides: Record<string, Partial<Stats> | null> = {}) {
  vi.mocked(lstat).mockImplementation(async input => {
    const path = String(input);
    const file = path === database || path === "/usr/bin/file";
    if (overrides[path] === null) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return {
      uid: 0, nlink: 1, size: 4096, mode: path === database ? 0o644 : 0o755,
      isFile: () => file, isDirectory: () => !file, ...overrides[path],
    } as Stats;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(realpath).mockImplementation(async input => String(input));
  fixture();
});

test.each(["x64", "arm64"] as const)("binds only the compiled database at file's lookup path on %s", async arch => {
  const roots = linuxSystemRoots(arch).required;
  const files = await discoverFileMagic([]);
  expect(files).toEqual([database]);
  const args = linuxSandboxArgs(request, arch, "/stage/tmp", [...roots, ...files]);
  const mounts = args.flatMap((arg, i) => arg === "--ro-bind" ? [args.slice(i + 1, i + 3)] : []);
  expect(mounts).toEqual([...roots.map(root => [root, root]), [database, guestDatabase]]);
  expect(linuxSandboxArgs(request, arch, "/stage/tmp", roots)).not.toContain(guestDatabase);
});

test("omits an absent or untrusted optional database without blocking command startup", async () => {
  for (const entry of [null, { isFile: () => false }, { uid: 1000 }, { mode: 0o664 }, { mode: 0o646 },
    { mode: 0o600 }, { mode: 0o4644 }, { nlink: 2 }, { size: 0 }]) {
    fixture({ [database]: entry });
    await expect(discoverFileMagic([])).resolves.toEqual([]);
  }
  fixture({ "/usr/bin/file": null });
  await expect(discoverFileMagic([])).resolves.toEqual([]);
});

test("rejects unsafe parent directories and separate mounts over the package or database", async () => {
  for (const mount of ["/usr/lib/file", database]) {
    await expect(discoverFileMagic([mount])).resolves.toEqual([]);
  }
  fixture({ "/usr/lib/file": { mode: 0o777 } });
  await expect(discoverFileMagic([])).resolves.toEqual([]);
  fixture();
  vi.mocked(realpath).mockImplementation(async path => path === "/usr/lib/file" ? "/elsewhere" : String(path));
  await expect(discoverFileMagic([])).resolves.toEqual([]);
});
