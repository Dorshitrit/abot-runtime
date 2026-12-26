import type { Stats } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { beforeEach, expect, test, vi } from "vitest";
import { discoverAlternativeSelections } from "../command-sandbox/linux/alternatives.js";
import { alternativePaths, linuxSandboxArgs, linuxSystemRoots, type AlternativeSelection } from "../command-sandbox/linux/plan.js";

vi.mock("node:fs/promises", () => ({ lstat: vi.fn(), readdir: vi.fn(), readlink: vi.fn(), realpath: vi.fn() }));
type Entry = { kind: "directory" | "file" | "link"; uid?: number; mode?: number; target?: string; actual?: string };
const entries = new Map<string, Entry>();
const alternatives = "/etc/alternatives";
const roots = linuxSystemRoots("x64").required;
const installed = [{ name: "awk", program: "/usr/bin/gawk" }, { name: "which", program: "/usr/bin/which.debianutils" }];
const request = { command: "awk 1", relativeCwd: ".", timeoutMs: 1000, directory: "/private/stage" };
const selectionLimit = 512, inventoryLimit = 2048;

function entryAt(path: unknown): Entry {
  const entry = entries.get(String(path));
  if (!entry) throw Object.assign(new Error("missing fixture entry"), { code: "ENOENT" });
  return entry;
}

function denied(): never {
  throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
}

/** Register a command the way update-alternatives installs it. */
function select(name: string, program: string, commandTarget = alternatives + "/" + name) {
  entries.set("/usr/bin/" + name, { kind: "link", target: commandTarget });
  entries.set(alternatives + "/" + name, { kind: "link", target: program });
}

function plan(selections: readonly AlternativeSelection[], coreutilsAliases: readonly string[] = []) {
  return linuxSandboxArgs(request, "x64", "/private/temp", roots, coreutilsAliases, selections);
}

beforeEach(() => {
  vi.resetAllMocks(); entries.clear();
  for (const path of ["/", "/etc", alternatives, "/usr", "/usr/bin"]) entries.set(path, { kind: "directory" });
  for (const { name, program } of installed) {
    entries.set(program, { kind: "file" });
    select(name, program);
  }
  vi.mocked(readdir).mockImplementation(async () => [...entries.keys()]
    .filter(path => path.startsWith(alternatives + "/")).map(path => path.slice(alternatives.length + 1)) as never);
  vi.mocked(lstat).mockImplementation(async path => {
    const entry = entryAt(path);
    return { uid: entry.uid ?? 0, mode: entry.mode ?? 0o755,
      isDirectory: () => entry.kind === "directory", isFile: () => entry.kind === "file", isSymbolicLink: () => entry.kind === "link" } as Stats;
  });
  vi.mocked(realpath).mockImplementation(async path => entryAt(path).actual ?? String(path));
  vi.mocked(readlink).mockImplementation(async path => entryAt(path).target!);
});

test("offers the commands whose selected program the guest already has", async () => {
  entries.set("/usr/bin/gcc-13", { kind: "file" });
  entries.set("/usr/bin/gcc", { kind: "link", target: "gcc-13" });
  select("cc", "/usr/bin/gcc");
  select("c++", "/usr/bin/gcc");
  select("relative", "/usr/bin/gawk", "../../etc/alternatives/relative");
  const selections = await discoverAlternativeSelections(roots, []);
  expect(selections).toEqual([
    installed[0], { name: "c++", program: "/usr/bin/gcc" }, { name: "cc", program: "/usr/bin/gcc" },
    { name: "relative", program: "/usr/bin/gawk" }, installed[1],
  ]);
  expect(() => plan(selections)).not.toThrow();
});

test("resolves a selected program through the same coreutils aliases as the guest", async () => {
  entries.set("/usr/bin/env", { kind: "link", target: "../lib/cargo/bin/coreutils/env" });
  entries.set("/usr/bin/gnuenv", { kind: "file" });
  select("runner", "/usr/bin/env");
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual(installed);
  await expect(discoverAlternativeSelections(roots, ["env"])).resolves.toEqual(
    [installed[0], { name: "runner", program: "/usr/bin/env" }, installed[1]]);
});

test("never hands the plan a selection that the plan refuses", async () => {
  entries.set("/usr/bin/env", { kind: "link", target: "../lib/cargo/bin/coreutils/env" });
  entries.set("/usr/bin/gnuenv", { kind: "file" });
  select("runner", "/usr/bin/env");
  select("vendor", "/usr/lib/cargo/bin/coreutils/env");
  const selections = await discoverAlternativeSelections(roots, ["env"]);
  expect(selections.map(selection => selection.name)).toEqual(["awk", "runner", "which"]);
  expect(() => plan(selections, ["env"])).not.toThrow();
});

test("leaves a command unavailable when its selected program cannot run in the guest", async () => {
  entries.set("/usr/bin/write.ul", { kind: "file", mode: 0o2755 });
  entries.set("/usr/bin/foreign", { kind: "file", uid: 1000 });
  entries.set("/usr/bin/shared", { kind: "file", mode: 0o775 });
  entries.set("/usr/bin/data", { kind: "file", mode: 0o644 });
  entries.set("/usr/bin/loop", { kind: "link", target: "loop" });
  for (const [name, program] of [
    ["java", "/usr/lib/jvm/default/bin/java"], ["editor", "/bin/nano"], ["nested", "/usr/bin/awk"],
    ["write", "/usr/bin/write.ul"], ["foreign-tool", "/usr/bin/foreign"], ["shared-tool", "/usr/bin/shared"],
    ["data-tool", "/usr/bin/data"], ["gone", "/usr/bin/gone-program"], ["loop-tool", "/usr/bin/loop"],
    ["upward", "../../usr/bin/gawk"], ["escape", "/usr/bin/../../work/tool"],
  ]) select(name, program);
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual(installed);
});

test("ignores entries that are not an exact root-owned command link", async () => {
  entries.set(alternatives + "/awk.1.gz", { kind: "link", target: "/usr/share/man/man1/gawk.1.gz" });
  entries.set(alternatives + "/README", { kind: "file" });
  entries.set("/usr/bin/plain", { kind: "file" });
  entries.set(alternatives + "/plain", { kind: "link", target: "/usr/bin/gawk" });
  select("renamed", "/usr/bin/gawk", alternatives + "/other");
  select("sibling", "/usr/bin/gawk", "../etc/alternatives/sibling");
  select("foreign-command", "/usr/bin/gawk");
  entries.set("/usr/bin/foreign-command", { kind: "link", uid: 1000, target: alternatives + "/foreign-command" });
  select("foreign-choice", "/usr/bin/gawk");
  entries.set(alternatives + "/foreign-choice", { kind: "link", uid: 1000, target: "/usr/bin/gawk" });
  for (const name of ["name with spaces", "-flag", "a".repeat(65)]) select(name, "/usr/bin/gawk");
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual(installed);
});

test("skips what it cannot read instead of failing", async () => {
  vi.mocked(readlink).mockImplementation(async path => path === alternatives + "/awk" ? denied() : entryAt(path).target!);
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual([installed[1]]);
  vi.mocked(readdir).mockImplementation(async () => denied());
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual([]);
});

test.each([
  ["is absent", () => entries.delete(alternatives)],
  ["has a writable ancestor", () => entries.set("/etc", { kind: "directory", mode: 0o777 })],
  ["belongs to another user", () => entries.set(alternatives, { kind: "directory", uid: 1000 })],
  ["is itself a link", () => entries.set(alternatives, { kind: "link", actual: "/elsewhere" })],
] as const)("leaves the guest unchanged when the alternatives directory %s", async (_, change) => {
  change();
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual([]);
  expect(readdir).not.toHaveBeenCalled();
});

test("inspects an inventory up to its bound and nothing beyond it", async () => {
  const pages = (count: number) => Array.from({ length: count }, (_, index) => "page" + index + ".1.gz");
  vi.mocked(readdir).mockResolvedValue(pages(inventoryLimit) as never);
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual([]);
  expect(lstat).toHaveBeenCalledWith("/usr/bin/page0.1.gz");
  vi.mocked(lstat).mockClear();
  vi.mocked(readdir).mockResolvedValue(pages(inventoryLimit + 1) as never);
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual([]);
  expect(lstat).not.toHaveBeenCalledWith("/usr/bin/page0.1.gz");
});

test("offers no more selections than the plan accepts", async () => {
  for (let index = installed.length; index < selectionLimit; index++) select("tool" + index, "/usr/bin/gawk");
  const selections = await discoverAlternativeSelections(roots, []);
  expect(selections).toHaveLength(selectionLimit);
  expect(() => plan(selections)).not.toThrow();
  select("one-more", "/usr/bin/gawk");
  await expect(discoverAlternativeSelections(roots, [])).resolves.toEqual([]);
});

test("accepts only plain command names as alternative names", () => {
  for (const name of ["awk", "c++", "x-www-browser", "X11", "a.b", "a".repeat(64)]) {
    expect(alternativePaths(name)).toEqual({ command: "/usr/bin/" + name, selection: alternatives + "/" + name });
  }
  for (const name of ["", ".", "..", ".hidden", "-flag", "a/b", "awk\n", "name with spaces", "a".repeat(65)]) {
    expect(alternativePaths(name)).toBeUndefined();
  }
});

test("creates the links inside the readonly view without mounting anything from /etc", () => {
  const plain = plan([]);
  expect(plain).not.toContain("/etc");
  const args = plan(installed);
  const created = ["--dir", "/etc", "--dir", alternatives,
    ...installed.flatMap(({ name, program }) => ["--symlink", program, alternatives + "/" + name])];
  const at = args.indexOf("/etc") - 1;
  expect(args.slice(at, at + created.length)).toEqual(created);
  expect([...args.slice(0, at), ...args.slice(at + created.length)]).toEqual(plain);
  expect(at + created.length).toBeLessThanOrEqual(args.indexOf("--remount-ro"));
  expect(args.filter((_, index) => args[index - 1] === "--ro-bind")).toEqual(roots);
});

test.each([
  ["an unsafe name", [{ name: "../escape", program: "/usr/bin/gawk" }]],
  ["a repeated name", [installed[0], installed[0]]],
  ["a program outside the mounted roots", [{ name: "awk", program: "/work/awk" }]],
  ["a program beside a mounted root", [{ name: "awk", program: "/usr/binx/awk" }]],
  ["a directory instead of a program", [{ name: "awk", program: "/usr/bin/gawk/" }]],
  ["a path that leaves a mounted root", [{ name: "awk", program: "/usr/bin/../../work/awk" }]],
  ["more selections than the limit", Array.from({ length: selectionLimit + 1 }, (_, index) => ({ name: "tool" + index, program: "/usr/bin/gawk" }))],
])("refuses to build a view with %s", (_, selections) => {
  expect(() => plan(selections)).toThrow("sandbox_linux_alternatives_plan_invalid");
});
