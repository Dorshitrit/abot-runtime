import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runManagedGuest } from "../command-sandbox/bridge/client.js";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, {recursive: true, force: true}))); });

async function startFixture(frames: readonly unknown[], hold = false, trackProjectMutations = false) {
  const root = await mkdtemp(join(tmpdir(), "abot-transport-"));
  roots.push(root);
  const project = join(root, "source");
  const scratch = join(root, "stage");
  await Promise.all([mkdir(project), mkdir(scratch)]);
  await writeFile(join(project, "demo.txt"), "before");
  const staged = await stageSandboxWorkspace({sourceRoot: project, scratchParent: scratch, relativeCwd: ".", stateDir: join(root, "state")});
  // Simulates the trusted bridge protocol. The fixture never interprets the command.
  const fixtureFile = join(root, "frames.json");
  await writeFile(fixtureFile, JSON.stringify(frames));
  const peer = [
    'const data = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));',
    'const lines = require("node:readline").createInterface({input: process.stdin});',
    'lines.on("line", line => {',
    ' if (JSON.parse(line).type !== "run") return;',
    ' if (process.argv[2] === "hold") { for (const frame of data) process.stdout.write(JSON.stringify(frame) + "\\n"); return; }',
    ' process.stdout.write(data.map(frame => JSON.stringify(frame) + "\\n").join(""), () => process.exit(0));',
    '});',
  ].join("\n");
  return runManagedGuest({file: process.execPath, args: ["-e", peer, fixtureFile, hold ? "hold" : "end"], env: {}},
    staged, undefined, {command: "fixture only", relativeCwd: ".", timeoutMs: 10_000, signal: AbortSignal.timeout(10_000),
      trackProjectMutations});
}

const done = {type: "done", exitCode: 0, timedOut: false, omitted: 0};

test("the bridge keeps only bounded, safe export diagnostics and supports a counts-only guest", async () => {
  const paths = ['report".txt', "../outside", "/host", 'keys/.env"file', 'private.key/sub".txt', 'C:/host".txt'];
  const detail = {stage: "export", reason: "unsupportedName", paths, count: paths.length, extra: "private"};
  const binary = {stage: "export", reason: "binary", count: 4,
    paths: ["backup.tar.gz", "secrets.txt", "../private.gz", ".hidden.gz"]};
  const child = await startFixture([{...done, omitted: paths.length + binary.count, exclusions: [detail, binary]}]);
  await expect(child.completion).resolves.toMatchObject({
    exclusions: [{stage: "export", reason: "unsupportedName", paths: ['report".txt'], count: paths.length},
      {stage: "export", reason: "binary", paths: ["backup.tar.gz"], count: 4}],
  });
  const legacy = await startFixture([{...done, omitted: 1}]);
  await expect(legacy.completion).resolves.toEqual({exitCode: 0, omitted: 1, changes: []});
});
const data = Buffer.from("after").toString("base64");

test("delivers the separate command pipes and returns the reviewed text after clean bridge exit", async () => {
  const process = await startFixture([{type: "stdout", data}, {type: "change", path: "demo.txt", executable: false, data}, done]);
  const chunks: Buffer[] = [];
  process.stdout.on("data", chunk => chunks.push(chunk));
  process.stderr.resume();
  await expect(process.completion).resolves.toEqual({exitCode: 0, omitted: 0, changes: [{path: "demo.txt", executable: false, after: "after"}]});
  expect(Buffer.concat(chunks).toString()).toBe("after");
});

test.each([
  {name: "incomplete", frames: []},
  {name: "repeated", frames: [done, done]},
  {name: "protected", frames: [{type: "change", path: ".env", executable: false, data}, done]},
])(
  "refuses $name output", async ({frames}) => {
    const child = await startFixture(frames);
    await expect(child.completion).rejects.toThrow();
  },
);

test("revokes a guest lease while the output consumer is backpressured", async () => {
  const chunk = {type: "stdout", data: Buffer.alloc(24 * 1024, 65).toString("base64")};
  const child = await startFixture(Array(3).fill(chunk), true);
  const failure = expect(child.completion).rejects.toThrow();
  await new Promise(resolve => child.stdout.once("readable", resolve));
  child.cancel();
  await failure;
});

const source = {type: "change", path: "demo.txt", data: null, executable: false};
const moved = {type: "change", path: "moved.txt", data, executable: false, renamedFrom: "demo.txt"};

test("requires a distinct, paired baseline deletion for a reported rename", async () => {
  const child = await startFixture([moved, source, done], false, true);
  await expect(child.completion).resolves.toMatchObject({changes: [{renamedFrom: "demo.txt"}, {path: "demo.txt", after: null}]});
});

test.each([true, false])("returns a deletion from an older peer with no host mutation evidence (requested=%s)", async requested => {
  const child = await startFixture([source, done], false, requested);
  expect((await child.completion).changes).toEqual([{path: "demo.txt", after: null, executable: false}]);
});

test("round-trips a confirmed deletion for an opted-in client", async () => {
  const child = await startFixture([{...source, removed: true}, done], false, true);
  await expect(child.completion).resolves.toMatchObject({changes: [{path: "demo.txt", after: null, removed: true}]});
});

test.each([
  ["rename without source", [moved, done], true],
  ["unknown source", [{...moved, renamedFrom: "other"}, source, done], true],
  ["reused source", [moved, {...moved, path: "more.txt"}, source, done], true],
  ["unlinked and renamed", [moved, {...source, removed: true}, done], true],
  ["deletion proof on write", [{...moved, removed: true}, source, done], true],
  ["unrequested proof", [{...source, removed: true}, done], false],
] as const)("rejects %s from the bridge", async (_name, frames, requested) => {
  const child = await startFixture(frames, false, requested);
  await expect(child.completion).rejects.toThrow();
});
