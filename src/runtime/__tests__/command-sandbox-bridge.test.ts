import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { collectGuestChanges, fingerprint } from "../command-sandbox/bridge/changes.js";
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

test("rejects a protected file before any guest write", async () => {
  const {project, npm} = await fixture();
  const frames = Readable.from([{type: "file", path: ".env", data: "", executable: false}]);
  await expect(receiveGuestInputs(frames[Symbol.asyncIterator](), project, npm, signal())).rejects.toThrow("sandbox_bridge_path");
  expect(await readdir(project)).toEqual([]);
});
