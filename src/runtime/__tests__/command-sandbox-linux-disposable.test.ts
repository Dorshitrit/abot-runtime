import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, test } from "vitest";
import { nodeChildReadinessCommand } from "../command-sandbox/bridge/guest-readiness.js";
import { disposeLinuxPrivateTree, startLinuxSandbox, verifyLinuxSandboxScratch } from "../command-sandbox/linux/index.js";

// Explicit opt-in on a disposable Linux host, as a provisioned non-root user,
// inside a scope of abot-sandbox.slice. Its numeric-UID scratch parent is mode 0700.
const enabled = process.platform === "linux" && process.env.ABOT_DISPOSABLE_LINUX_SANDBOX === "1";

test.skipIf(!enabled)("streams a benign offline command and writes a file only into its staged project", async () => {
  const parent = "/run/abot-sandbox/" + process.getuid!();
  await verifyLinuxSandboxScratch(parent);
  const directory = await mkdtemp(join(parent, "acceptance-"));
  try {
    await mkdir(join(directory, "project"), { mode: 0o700 });
    await writeFile(join(directory, "project", "input.txt"), "fixture\n", { mode: 0o600 });
    const child = await startLinuxSandbox({
      directory, relativeCwd: "project", timeoutMs: 15_000,
      command: "cat input.txt && printf 'complete\\n' > result.txt && printf 'notice\\n' >&2",
    });
    const [out, err, result] = await Promise.all([text(child.stdout), text(child.stderr), child.completion]);
    expect(out).toBe("fixture\n");
    expect(err).toBe("notice\n");
    expect(result).toEqual({ exitCode: 0 });
    expect(await readFile(join(directory, "project", "result.txt"), "utf8")).toBe("complete\n");
  } finally { await disposeLinuxPrivateTree(directory); }
}, 30_000);

test.skipIf(!enabled)("streams literal UTF-8 to Bash separately from the namespace gate", async () => {
  const parent = "/run/abot-sandbox/" + process.getuid!();
  await verifyLinuxSandboxScratch(parent);
  const directory = await mkdtemp(join(parent, "acceptance-stdin-"));
  const stdin = " \tשלום 🌍\n'\" $(date) $HOME\r\n" + "界".repeat(24_000);
  try {
    await writeFile(join(directory, "news.txt"), "original\n");
    const child = await startLinuxSandbox({directory, relativeCwd: ".", command: "cat >> news.txt", stdin, timeoutMs: 15_000});
    const [out, err, result] = await Promise.all([text(child.stdout), text(child.stderr), child.completion]);
    expect({out, err, result}).toEqual({out: "", err: "", result: {exitCode: 0}});
    expect(await readFile(join(directory, "news.txt"), "utf8")).toBe("original\n" + stdin);
  } finally { await disposeLinuxPrivateTree(directory); }
}, 30_000);

test.skipIf(!enabled)("captures child stdio from Node and reads npm project metadata offline", async () => {
  const parent = "/run/abot-sandbox/" + process.getuid!();
  await verifyLinuxSandboxScratch(parent);
  const directory = await mkdtemp(join(parent, "acceptance-node-"));
  try {
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "offline-fixture", version: "1.0.0" }));
    const child = await startLinuxSandbox({ directory, relativeCwd: ".", timeoutMs: 30_000,
      command: nodeChildReadinessCommand + " && npm --offline --ignore-scripts pkg get name" });
    const [out, , result] = await Promise.all([text(child.stdout), text(child.stderr), child.completion]);
    expect(out.trim().split("\n")).toEqual(["child-ready", '"offline-fixture"']);
    expect(result).toEqual({ exitCode: 0 });
  } finally { await disposeLinuxPrivateTree(directory); }
}, 45_000);

test.skipIf(!enabled)("runs commands that Debian links through the alternatives directory", async () => {
  const parent = "/run/abot-sandbox/" + process.getuid!();
  await verifyLinuxSandboxScratch(parent);
  const directory = await mkdtemp(join(parent, "acceptance-alternatives-"));
  try {
    await writeFile(join(directory, "input.txt"), "fixture value\n", { mode: 0o600 });
    const child = await startLinuxSandbox({ directory, relativeCwd: ".", timeoutMs: 15_000,
      command: "awk '{ print $1 }' input.txt && which awk" });
    const [out, , result] = await Promise.all([text(child.stdout), text(child.stderr), child.completion]);
    expect(out).toBe("fixture\n/usr/bin/awk\n");
    expect(result).toEqual({ exitCode: 0 });
  } finally { await disposeLinuxPrivateTree(directory); }
}, 30_000);

test.skipIf(!enabled)("identifies content with the system file database in the isolated view", async () => {
  const parent = "/run/abot-sandbox/" + process.getuid!();
  await verifyLinuxSandboxScratch(parent);
  const directory = await mkdtemp(join(parent, "acceptance-file-"));
  try {
    await writeFile(join(directory, "note.txt"), "fixture value\n");
    await writeFile(join(directory, "document.txt"), "%PDF-1.7\n%%EOF\n");
    const child = await startLinuxSandbox({ directory, relativeCwd: ".", timeoutMs: 15_000,
      command: "file -b note.txt && file -b --mime-type document.txt" });
    const [out, err, result] = await Promise.all([text(child.stdout), text(child.stderr), child.completion]);
    expect(result).toEqual({ exitCode: 0 });
    expect(err).toBe("");
    expect(out).toBe("ASCII text\napplication/pdf\n");
  } finally { await disposeLinuxPrivateTree(directory); }
}, 30_000);

test.skipIf(!enabled)("cancels a waiting process before releasing its scratch directory", async () => {
  const parent = "/run/abot-sandbox/" + process.getuid!();
  await verifyLinuxSandboxScratch(parent);
  const directory = await mkdtemp(join(parent, "acceptance-cancel-"));
  try {
    const child = await startLinuxSandbox({ directory, relativeCwd: ".", command: "sleep 30", timeoutMs: 25_000 });
    child.stdout.resume();
    child.stderr.resume();
    child.cancel();
    await expect(child.completion).rejects.toThrow("sandbox_linux_cancelled");
  } finally { await disposeLinuxPrivateTree(directory); }
}, 40_000);
