import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { windowsWorkerProcess } from "../command-sandbox/host/wsl-runtime-powershell.js";

// This exercises Windows PowerShell's real native stream buffering. Flushing only when
// stdin closes would deadlock commands that wait for an answer while keeping the lease open.
test.skipIf(process.platform !== "win32")("the Windows proxy forwards short binary frames before input closes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abot-wsl-pipe-"));
  const fixture = join(directory, "owner ’ for proxy.mjs");
  const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    await writeFile(fixture, "process.stdin.on('data', b => process.stdout.write(b));\n");
    const launch = windowsWorkerProcess(shell, process.execPath, fixture, "command");
    const child = spawn(launch.file, launch.args, {cwd: directory, windowsHide: true, stdio: "pipe"});
    const chunks: Buffer[] = [];
    const frame = Buffer.from([0, 13, 10, 255, 26]);
    child.stderr.resume();
    const exit = once(child, "close");
    const orphanTimeout = setTimeout(() => child.kill(), 10_000);
    try {
      child.stdin.write(frame);
      for await (const chunk of child.stdout.iterator({destroyOnReturn: false})) {
        chunks.push(Buffer.from(chunk));
        if (Buffer.concat(chunks).length >= frame.length) break;
      }
      assert.deepEqual(Buffer.concat(chunks), frame);
      child.stdin.end();
      assert.equal((await exit)[0], 0);
    } finally {
      clearTimeout(orphanTimeout);
      child.stdin.destroy();
      if (child.exitCode === null) child.kill();
    }
  } finally { await rm(directory, {recursive: true, force: true}); }
}, 15_000);
