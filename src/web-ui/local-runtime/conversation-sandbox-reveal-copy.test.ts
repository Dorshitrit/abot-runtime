import { lstat, mkdtemp, readFile, readdir, realpath, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { revealTemporarySandboxCopy } from "./conversation-sandbox-reveal-copy.js";

let root: string;
beforeEach(async () => {root = await realpath(await mkdtemp(join(tmpdir(), "abot-temp-reveal-")));});
afterEach(async () => {await rm(root, {recursive: true, force: true});});
const valid = async () => {};
const bytes = Buffer.from("original temporary file");
async function reveal(scope: string, name = "folder/hello.txt") {
  let path = "";
  await revealTemporarySandboxCopy(scope, name, bytes, valid, async output => {path = output;}, root);
  return path;
}

test("revision and request-scoped copies reuse their own folder, recover a moved file, and preserve edits", async () => {
  const original = await reveal("session and turn A");
  expect(await reveal("session and turn B")).not.toBe(original);
  await unlink(original);
  expect(await reveal("session and turn A")).toBe(original);
  expect(await readFile(original)).toEqual(bytes);
  await writeFile(original, "my edits");
  await expect(reveal("session and turn A")).rejects.toThrow();
  expect(await readFile(original, "utf8")).toBe("my edits");
  await utimes(dirname(original), 0, 0);
  await reveal("another turn");
  expect(await readFile(original, "utf8")).toBe("my edits");
});

test("cache prunes unchanged old exports and never writes a control filename or invokes a stale reveal", async () => {
  const path = await reveal("first", "folder/desktop.ini");
  expect(basename(path)).toBe("desktop.ini.txt");
  await utimes(dirname(path), 0, 0);
  const second = await reveal("second");
  await expect(lstat(path)).rejects.toMatchObject({code: "ENOENT"});
  const cache = dirname(dirname(second)), before = await readdir(cache);
  const changed = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("scope changed"));
  const launch = vi.fn();
  await expect(revealTemporarySandboxCopy("third", "hello.txt", bytes, changed, launch, root)).rejects.toThrow("scope changed");
  expect(launch).not.toHaveBeenCalled();
  expect(await readdir(cache)).toEqual(before);
  await expect(reveal("fourth", "../escape.txt")).rejects.toThrow();
});
