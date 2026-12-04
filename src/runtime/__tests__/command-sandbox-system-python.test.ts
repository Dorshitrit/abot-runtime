import type { Stats } from "node:fs";
import { lstat, opendir, readFile, readlink, realpath } from "node:fs/promises";
import { posix } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { linuxSandboxArgs } from "../command-sandbox/linux/plan.js";
import { discoverPythonRoots } from "../command-sandbox/linux/python.js";

vi.mock("node:fs/promises", () => ({
  lstat: vi.fn(), opendir: vi.fn(), readFile: vi.fn(), readlink: vi.fn(), realpath: vi.fn(),
}));
type Entry = {type: "file" | "dir" | "link"; text?: string; uid?: number; mode?: number};
const entries = new Map<string, Entry>();
const name = "python3.12", root = "/usr/lib/" + name, executable = "/usr/bin/python3";
const info = "/var/lib/dpkg/info/lib" + name;
function put(path: string, entry: Entry) {
  if (path !== "/" && !entries.has(posix.dirname(path))) put(posix.dirname(path), {type: "dir"});
  entries.set(path, entry);
}
function item(path: string) {
  const entry = entries.get(path);
  if (!entry) throw Object.assign(new Error("missing fixture"), {code: "ENOENT"});
  return entry;
}
function metadata(path: string) {
  const entry = item(path);
  return {uid: entry.uid ?? 0, mode: entry.mode ?? (entry.type === "dir" ? 0o755 : 0o644), size: entry.text?.length ?? 0,
    isDirectory: () => entry.type === "dir", isFile: () => entry.type === "file", isSymbolicLink: () => entry.type === "link"};
}
function manifest(component: "minimal" | "stdlib", architecture: string, paths: string[]) {
  put(info + "-" + component + architecture + ".list", {type: "file", text: ["/.", root, ...paths].join("\n")});
}
beforeEach(() => {
  entries.clear(); vi.resetAllMocks();
  put(executable, {type: "link", text: name});
  put("/usr/bin/" + name, {type: "file", mode: 0o755});
  put(root + "/encodings/__init__.py", {type: "file"});
  put(root + "/os.py", {type: "file"});
  manifest("minimal", ":amd64", [root + "/encodings", root + "/encodings/__init__.py", root + "/os.py"]);
  vi.mocked(lstat).mockImplementation(async path => metadata(String(path)) as Stats);
  vi.mocked(realpath).mockImplementation(async path => {
    const entry = item(String(path));
    return entry.type === "link" ? posix.resolve(posix.dirname(String(path)), entry.text!) : String(path);
  });
  vi.mocked(readlink).mockImplementation(async path => item(String(path)).text!);
  vi.mocked(readFile).mockImplementation(async path => item(String(path)).text!);
  vi.mocked(opendir).mockImplementation(async path => {
    const children = [...entries.keys()].filter(key => key !== "/" && posix.dirname(key) === path);
    return {async *[Symbol.asyncIterator]() {
      for (const child of children) yield {name: posix.basename(child), ...metadata(child)};
    }} as never;
  });
});

test("selects packaged files for the default interpreter, with clean subtrees bound read-only", async () => {
  const files = ["json/__init__.py", "lib-dynload/math.cpython-312-x86_64-linux-gnu.so", "sitecustomize.py"];
  for (const file of files) put(root + "/" + file, {type: "file"});
  manifest("stdlib", ":amd64", ["json", "lib-dynload", ...files].map(path => root + "/" + path));
  put(root + "/json/__pycache__/__init__.cpython-312.pyc", {type: "file"});
  for (const path of ["site-packages/company/private.py", "dist-packages/tool.pth", "private.py", "os-backup.ini"])
    put(root + "/" + path, {type: "file"});
  put("/usr/bin/python3.11", {type: "file", mode: 0o755});
  put("/usr/lib/python3.11/os.py", {type: "file"});
  const paths = await discoverPythonRoots("x64", []);
  expect(paths).toEqual(["encodings", "json", "lib-dynload", "os.py"].map(path => root + "/" + path));
  const args = linuxSandboxArgs({command: "python3", timeoutMs: 1000, relativeCwd: ".", directory: "/stage/work"}, "x64", "/stage/temp", paths);
  expect(args.filter((_, i) => args[i - 1] === "--ro-bind")).toEqual(paths);
  expect(args.slice(args.indexOf("PYTHONNOUSERSITE") - 1, args.indexOf("PYTHONNOUSERSITE") + 2))
    .toEqual(["--setenv", "PYTHONNOUSERSITE", "1"]);
});

test("keeps packaged siblings usable around nested private files and unregistered bytecode", async () => {
  put(root + "/encodings/private.txt", {type: "file"});
  put(root + "/encodings/__pycache__/private.cpython-312.pyc", {type: "file"});
  expect(await discoverPythonRoots("x64", [])).toEqual([root + "/encodings/__init__.py", root + "/os.py"]);
});

test("accepts a registered multiarch sysconfig alias and ignores an unregistered alias destination", async () => {
  const real = "/usr/lib/aarch64-linux-gnu/" + name + "/_sysconfigdata__aarch64-linux-gnu.py";
  const alias = root + "/_sysconfigdata__linux_aarch64-linux-gnu.py", local = root + "/_other.py";
  put(executable, {type: "link", text: "/usr/bin/" + name});
  put(real, {type: "file"}); put(alias, {type: "link", text: real});
  put(local, {type: "link", text: "/etc/private.py"}); put("/etc/private.py", {type: "file"});
  const minimal = item(info + "-minimal:amd64.list").text!;
  put(info + "-minimal:arm64.list", {type: "file", text: minimal});
  manifest("stdlib", ":arm64", [real, alias, local]);
  expect(await discoverPythonRoots("arm64", [])).toEqual([alias, root + "/encodings", root + "/os.py"]);
});

test("keeps an absent interpreter optional and handles unqualified minimal-only manifests", async () => {
  put(info + "-minimal.list", item(info + "-minimal:amd64.list")); entries.delete(info + "-minimal:amd64.list");
  expect(await discoverPythonRoots("x64", [])).toEqual([root + "/encodings", root + "/os.py"]);
  entries.delete(executable);
  vi.mocked(readFile).mockClear();
  expect(await discoverPythonRoots("x64", [])).toEqual([]);
  expect(readFile).not.toHaveBeenCalled();
});

test.each(["foreign-link", "wrong-version", "package-ownership", "module-mode", "stdlib-submount", "missing-manifest", "oversized-manifest"])(
  "refuses an unverifiable Python installation: %s", async condition => {
    if (condition === "foreign-link") put(executable, {type: "link", text: "/tmp/" + name});
    if (condition === "wrong-version") put(executable, {type: "link", text: "python3.11"});
    if (condition === "package-ownership") item(info + "-minimal:amd64.list").uid = 1000;
    if (condition === "module-mode") item(root + "/encodings/__init__.py").mode = 0o666;
    if (condition === "missing-manifest") entries.delete(info + "-minimal:amd64.list");
    if (condition === "oversized-manifest") item(info + "-minimal:amd64.list").text = "x".repeat(513 * 1024);
    await expect(discoverPythonRoots("x64", condition === "stdlib-submount" ? [root] : [])).rejects.toThrow();
  });
