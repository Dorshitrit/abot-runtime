import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { wslConfiguration } from "../command-sandbox/host/bootstrap.js";
import * as host from "../command-sandbox/host/process.js";
import { wslBinfmtPaths, wslBinfmtPolicy } from "../command-sandbox/host/wsl-binfmt.js";
import { configureWslImage } from "../command-sandbox/host/wsl.js";

const identity = "a".repeat(64);
const managedFiles = ["etc/wsl.conf", "etc/abot-sandbox-installation", ...wslBinfmtPaths];
const expectedContents = [wslConfiguration, identity + "\n", ...wslBinfmtPaths.map(() => wslBinfmtPolicy)];
let staging: string;

afterEach(async () => {
  vi.restoreAllMocks();
  if (staging) await rm(staging, { recursive: true, force: true });
});

test("replaces both spellings of each managed entry and defines root-owned files and directories before WSL import", async () => {
  staging = await mkdtemp(join(tmpdir(), "abot-wsl-image-"));
  vi.spyOn(host, "systemTool").mockReturnValue("tar.exe");
  vi.spyOn(host, "hostEnvironment").mockReturnValue({});
  const run = vi.spyOn(host, "runHost").mockResolvedValue("");
  const archive = await configureWslImage(staging, identity);

  expect(run.mock.calls).toHaveLength(2);
  const [copy, append] = run.mock.calls;
  expect(copy[0]).toMatchObject({ cwd: staging, args: ["-cf", archive,
    ...managedFiles.flatMap(path => ["--exclude", path, "--exclude", "./" + path]), "@ubuntu.wsl"] });
  expect(append[0]).toMatchObject({ cwd: staging, args: ["-rf", archive, "@configuration.mtree"] });
  const manifest = (await readFile(join(staging, "configuration.mtree"), "utf8")).split("\n");
  expect(manifest).toContain("/set uid=0 gid=0");
  for (const path of wslBinfmtPaths)
    expect(manifest).toContain("./" + posix.dirname(path) + " type=dir mode=0755");
  for (const [i, path] of managedFiles.entries()) {
    const prefix = "./" + path + " type=file mode=0644 contents=";
    const entry = manifest.find(line => line.startsWith(prefix));
    expect(entry).toBeDefined();
    expect(await readFile(join(staging, entry!.slice(prefix.length)), "utf8")).toBe(expectedContents[i]);
  }
});

test.runIf(process.platform === "win32")("Windows bsdtar produces one authoritative copy with Unix modes while retaining unrelated image files", async () => {
  staging = await mkdtemp(join(tmpdir(), "abot-wsl-image-"));
  const source = join(staging, "upstream");
  const tar = (args: string[]) => execFileSync(host.systemTool("tar.exe"), args,
    { cwd: staging, encoding: "utf8", windowsHide: true });
  for (const path of [...managedFiles, "etc/keep"]) {
    await mkdir(join(source, dirname(path)), { recursive: true });
    await writeFile(join(source, path), "upstream");
  }
  tar(["-cf", "ubuntu.wsl", "-C", source, "etc/keep", ...managedFiles.flatMap(path => [path, "./" + path])]);
  const archive = await configureWslImage(staging, identity);
  const names = tar(["-tf", archive]).split(/\r?\n/).map(path => path.replace(/^\.\//, ""));
  const entries = tar(["-tvf", archive, "--numeric-owner"]).split(/\r?\n/);
  for (const [i, path] of managedFiles.entries()) {
    expect(names.filter(name => name === path)).toHaveLength(1);
    expect(tar(["-xOf", archive, "./" + path])).toBe(expectedContents[i]);
    expect(entries.find(line => line.endsWith(" ./" + path))).toMatch(/^-rw-r--r--\s+\d+\s+0\s+0\s/);
  }
  for (const path of wslBinfmtPaths)
    expect(entries.find(line => line.endsWith(" ./" + posix.dirname(path) + "/"))).toMatch(/^drwxr-xr-x\s+\d+\s+0\s+0\s/);
  expect(tar(["-xOf", archive, "etc/keep"])).toBe("upstream");
});
