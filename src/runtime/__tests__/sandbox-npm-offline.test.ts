import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { prepareSandboxNpmDependencies } from "../command-sandbox/npm/prepare.js";
import { lockBytes, replyWith } from "./support/sandbox-npm-fixture.js";

test("installs the inert verified tarball using npm ci with an empty offline cache", async () => {
  const stagingParent = await mkdtemp(join(tmpdir(), "abot-offline-npm-"));
  try {
    const prepared = await prepareSandboxNpmDependencies(lockBytes(), { stagingParent, openTarball: async () => replyWith() });
    const home = join(stagingParent, "home");
    const cache = join(stagingParent, "cache");
    const emptyNpmrc = join(stagingParent, "empty.npmrc");
    await mkdir(home);
    await writeFile(emptyNpmrc, "");
    const nodeBin = dirname(process.execPath);
    const npmCli = process.platform === "win32"
      ? join(nodeBin, "node_modules", "npm", "bin", "npm-cli.js")
      : await realpath(join(nodeBin, "npm"));
    await promisify(execFile)(process.execPath, [
      npmCli, "ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
      "--cache", cache, "--userconfig", emptyNpmrc, "--globalconfig", join(home, "global.npmrc"),
    ], {
      cwd: prepared.directory, timeout: 15_000, maxBuffer: 256 * 1024,
      env: { PATH: nodeBin, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) },
    });
    expect(await readFile(join(prepared.directory, "node_modules", "sandbox-fixture", "message.txt"), "utf8")).toBe("sandbox test\n");
  } finally {
    await rm(stagingParent, { recursive: true, force: true });
  }
}, 25_000);
