import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { runManagedGuest } from "../command-sandbox/bridge/client.js";
import { changeLimits, collectGuestChanges, fingerprint, installedModulesStamp } from "../command-sandbox/bridge/changes.js";
import { trackGuestProjectFiles } from "../command-sandbox/bridge/project-file-tracking.js";
import { readFrames } from "../command-sandbox/bridge/frames.js";
import { parseStart, receiveGuestInputs } from "../command-sandbox/bridge/guest-input.js";

const scratch: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "abot-guest-protocol-"));
  scratch.push(root);
  const project = join(root, "project"), npm = join(root, "npm");
  await mkdir(project, {mode: 0o700});
  return {project, npm};
}
afterEach(async () => {
  await Promise.all(scratch.splice(0).map(path => rm(path, {force: true, recursive: true})));
});
const signal = () => new AbortController().signal;

test("decodes only complete bounded frames across pipe chunks", async () => {
  const iterator = readFrames(Readable.from(['{"type"', ':"run"}\n','{"type"']), 128);
  expect((await iterator.next()).value).toEqual({type: "run"});
  await expect(iterator.next()).rejects.toThrow("sandbox_bridge_truncated");
  const bounded = readFrames(Readable.from(["a".repeat(64)]), 32);
  await expect(bounded.next()).rejects.toThrow("sandbox_bridge_byte_limit");
  expect(() => parseStart({type: "start", version: 2, command: "fixture", cwd: ".", timeoutMs: 100})).toThrow();
});

test("imports copied bytes and returns changes only after comparing them with the input", async () => {
  const {project, npm} = await fixture();
  const content = Buffer.from("old\n");
  const frames = Readable.from([
    {type: "directory", path: "src"},
    {type: "file", path: "src/main.js", data: content.toString("base64"), executable: false},
    {type: "run"},
  ]);
  const received = await receiveGuestInputs(frames[Symbol.asyncIterator](), project, npm, signal());
  expect(received.files.get("src/main.js")).toEqual({sha256: fingerprint(content), executable: false});
  expect(await readFile(join(project, "src/main.js"))).toEqual(content);
  await writeFile(join(project, "src/main.js"), "updated\n");
  await writeFile(join(project, ".env"), "fixture");
  const result = await collectGuestChanges(project, received.files, signal());
  expect(result.changes).toEqual([{path: "src/main.js", executable: false, after: "updated\n"}]);
  expect(result.omitted).toBe(1);
});

test("reports bounded export reasons while keeping sensitive names and file contents private", async () => {
  const {project} = await fixture();
  await writeFile(join(project, ".env"), "do not share");
  await writeFile(join(project, "private-note.txt"), "TOKEN=private-value");
  await writeFile(join(project, "image.dat"), "data\0");
  const large = Buffer.alloc(2 * 1024 * 1024 + 1);
  for (let i = 0; i < 7; i++) await writeFile(join(project, `heading-${i}.txt`), large);
  const result = await collectGuestChanges(project, new Map(), signal());
  expect(result).toMatchObject({changes: [], omitted: 10, exclusions: expect.arrayContaining([
    {stage: "export", reason: "protected", count: 2},
    {stage: "export", reason: "binary", count: 1, paths: ["image.dat"]},
    {stage: "export", reason: "oversized", count: 7, paths: expect.any(Array), maxBytes: 2097152},
  ])});
  expect(result.exclusions?.find(entry => entry.reason === "oversized")?.paths).toHaveLength(4);
  expect(JSON.stringify(result)).not.toMatch(/private-note|private-value|\.env|do not share|TOKEN/);
});

test.skipIf(process.platform === "win32")("a quoted export name survives as data while an unsafe name is withheld", async () => {
  const {project} = await fixture();
  await writeFile(join(project, 'דו"ח.txt'), "untrusted text");
  await writeFile(join(project, "bad\nname"), "untrusted text");
  const result = await collectGuestChanges(project, new Map(), signal());
  expect(result).toEqual({omitted: 2, changes: [], exclusions: [
    {stage: "export", reason: "unsupportedName", count: 2, paths: ['דו"ח.txt']},
  ]});
});

test("only unchanged dependencies installed before the command are excluded from output accounting", async () => {
  const {project} = await fixture();
  const nested = join(project, "node_modules", "pkg", "lib");
  await mkdir(nested, {recursive: true});
  await writeFile(join(nested, "index.js"), "export {}");
  const installed = await installedModulesStamp(project, signal());
  expect(installed).toBeTruthy();
  const files = new Map([["note.txt", {sha256: fingerprint(Buffer.from("original")), executable: false}]]);
  const scan = () => collectGuestChanges(project, files, signal(), undefined, undefined, installed);
  expect(await scan()).toMatchObject({omitted: 0, changes: [{path: "note.txt", after: null}]});
  expect(await collectGuestChanges(project, files, signal())).toMatchObject({omitted: 1});
  await writeFile(join(nested, "copy.txt"), "original");
  expect(await scan()).toMatchObject({omitted: 1, exclusions: [{reason: "dependencyTree"}]});
});

test("reports only new empty leaves and removed directories for tracked projects", async () => {
  const {project, npm} = await fixture();
  const frames = Readable.from([
    {type: "directory", path: "kept"},
    {type: "directory", path: "old"},
    {type: "directory", path: "old/nested"},
    {type: "file", path: "old/file", data: "", executable: false},
    {type: "run"},
  ]);
  const input = await receiveGuestInputs(frames[Symbol.asyncIterator](), project, npm, signal());
  await rm(join(project, "old"), {recursive: true});
  await mkdir(join(project, "fresh", "empty"), {recursive: true});
  await mkdir(join(project, "ignored"));
  await writeFile(join(project, "ignored", ".env"), "");
  await mkdir(join(project, "with-file"));
  await writeFile(join(project, "with-file", "one"), "one");
  const result = await collectGuestChanges(project, input.files, signal(), undefined, input.directories);
  expect(result.directories).toEqual({created: ["fresh/empty"], removed: ["old", "old/nested"]});
  expect(result.changes.map(change => change.path).sort()).toEqual(["old/file", "with-file/one"]);
  expect(result.omitted).toBe(1);
  expect(await collectGuestChanges(project, input.files, signal())).not.toHaveProperty("directories");
});

test("rejects a file in place of an originally empty directory", async () => {
  const {project} = await fixture();
  await writeFile(join(project, "empty"), "file");
  await expect(collectGuestChanges(project, new Map(), signal(), undefined, new Set(["empty"])))
    .rejects.toThrow("sandbox_diff_type_changed");
});

function directoryReply(directories: unknown, trackProjectMutations = true, file?: string) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  if (file) stdout.write(JSON.stringify({type: "change", path: file, executable: false, data: ""}) + "\n");
  stdout.end(JSON.stringify({type: "done", exitCode: 0, timedOut: false, omitted: 0, directories}) + "\n");
  const transport = {stdin, stdout, stderr, started: Promise.resolve(), closed: Promise.resolve(0), cancel() {}};
  const baseline = {directories: new Map([["old", {}]]), files: new Map([["one", {text: "", mode: 0o600}]])};
  return runManagedGuest({transport}, {directory: "project", baseline}, undefined,
    {command: "fixture", relativeCwd: ".", timeoutMs: 1000, signal: signal(), trackProjectMutations}).completion;
}

test("accepts directory-only operations and leaves file and directory change counts independent", async () => {
  const directories = {created: ["new/nested"], removed: ["old"]};
  await expect(directoryReply(directories)).resolves.toMatchObject({changes: [], directories});
  const full = {created: Array.from({length: changeLimits.count}, (_, i) => "d" + i), removed: []};
  await expect(directoryReply(full, true, "file")).resolves.toMatchObject({directories: full, changes: [{path: "file"}]});
  await expect(directoryReply(directories, false)).rejects.toThrow();
});

test.each([
  {created: ["../outside"]}, {created: [""]}, {created: [".env"]}, {created: ["old"]}, {removed: ["unknown"]},
  {created: ["one/sub"]}, {created: ["dup", "dup"]}, {created: ["leaf", "leaf/sub"]}, {created: ["one"]},
  {created: ["file"]}, {created: ["file/sub"]}, {created: ["old/sub"], removed: ["old"]},
  {created: Array.from({length: changeLimits.count + 1}, (_, i) => "d" + i)},
])("rejects invalid directory changes from the guest (%#)", async changes => {
  await expect(directoryReply({created: [], removed: [], ...changes}, true, "file")).rejects.toThrow();
});

test("rejects a protected file before any guest write", async () => {
  const {project, npm} = await fixture();
  const frames = Readable.from([{type: "file", path: ".env", data: "", executable: false}]);
  await expect(receiveGuestInputs(frames[Symbol.asyncIterator](), project, npm, signal())).rejects.toThrow("sandbox_bridge_path");
  expect(await readdir(project)).toEqual([]);
});

test.skipIf(process.platform === "win32")("distinguishes unlinked, moved, and excluded guest originals", async () => {
  const {project} = await fixture();
  const baseline = new Map(["remove", "replace", "dest", "hidden", "edited"].map(name =>
    [name, {sha256: fingerprint(Buffer.from("same")), executable: false}]));
  for (const path of baseline.keys()) await writeFile(join(project, path), "same");
  await mkdir(join(project, "node_modules"));
  const tracked = await trackGuestProjectFiles(project, baseline.keys(), signal());
  try {
    await rm(join(project, "remove"));
    await rename(join(project, "replace"), join(project, "dest"));
    await rename(join(project, "hidden"), join(project, "node_modules", "hidden"));
    await rename(join(project, "edited"), join(project, "new"));
    await writeFile(join(project, "new"), "updated");
    const {changes, omitted} = await collectGuestChanges(project, baseline, signal(), tracked);
    const byPath = new Map(changes.map(change => [change.path, change]));
    expect(omitted).toBe(1);
    expect(byPath.size).toBe(6);
    expect(byPath.get("remove")).toEqual({path: "remove", after: null, executable: false, removed: true});
    expect(byPath.get("dest")).toEqual({path: "dest", after: "same", executable: false, renamedFrom: "replace"});
    expect(byPath.get("new")).toEqual({path: "new", after: "updated", executable: false, renamedFrom: "edited"});
    for (const path of ["hidden", "replace", "edited"]) expect(byPath.get(path)).toEqual({path, after: null, executable: false});
  } finally { await tracked.close(); }
});

test.skipIf(process.platform === "win32")("keeps the old name of a moved file whose rewritten content is not reported", async () => {
  const {project} = await fixture();
  const baseline = new Map([["source", {sha256: fingerprint(Buffer.from("same")), executable: false}]]);
  await writeFile(join(project, "source"), "same");
  const tracked = await trackGuestProjectFiles(project, baseline.keys(), signal());
  try {
    await writeFile(join(project, "source"), Buffer.from([0xff, 0xfe, 0x00]));
    await rename(join(project, "source"), join(project, "moved"));
    const {changes, omitted} = await collectGuestChanges(project, baseline, signal(), tracked);
    expect(omitted).toBe(1);
    expect(changes).toEqual([{path: "source", after: null, executable: false}]);
  } finally { await tracked.close(); }
});

test.skipIf(process.platform === "win32")("leaves an overlapping rename chain and an untracked removal without destructive evidence", async () => {
  const {project} = await fixture();
  const baseline = new Map(["one", "two", "untracked"].map(name => [name, {sha256: fingerprint(Buffer.from(name)), executable: false}]));
  for (const path of baseline.keys()) await writeFile(join(project, path), path);
  const tracked = await trackGuestProjectFiles(project, ["one", "two"], signal());
  try {
    await rename(join(project, "two"), join(project, "three"));
    await rename(join(project, "one"), join(project, "two"));
    await rm(join(project, "untracked"));
    const {changes} = await collectGuestChanges(project, baseline, signal(), tracked);
    expect(changes).toHaveLength(4);
    for (const change of changes) {
      expect(change.renamedFrom).toBeUndefined();
      expect(change.removed).toBeUndefined();
    }
  } finally { await tracked.close(); }
});

test.skipIf(process.platform === "win32")("holds inode references in the guest supervisor only and releases them afterwards", async () => {
  const {project} = await fixture();
  const file = join(project, "held");
  await writeFile(file, "input");
  const original = await stat(file, {bigint: true});
  const tracked = await trackGuestProjectFiles(project, ["held"], signal());
  try {
    const script = [
      'const fs = require("node:fs");',
      'for (const name of fs.readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd")) {',
      ' let info; try {info = fs.fstatSync(Number(name), {bigint: true});} catch {continue;}',
      ' if (info.dev + ":" + info.ino === process.argv[1]) process.exit(1);',
      '}',
    ].join("\n");
    execFileSync(process.execPath, ["-e", script, original.dev + ":" + original.ino]);
    await rm(file);
    expect(await tracked.removed("held")).toBe(true);
  } finally { await tracked.close(); }
  expect(await tracked.removed("held")).toBe(false);
});
