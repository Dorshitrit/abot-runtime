import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { discardSandboxSessionFiles, prepareSessionWorkspace, readRetainedSessionFiles } from "../command-sandbox/workspace/session.js";
import { digest } from "../command-sandbox/review/contracts.js";
import { listSandboxReviews } from "../command-sandbox/review/store.js";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, {force: true, recursive: true}))); });
const change = (path: string, after: string | null) => ({path, after, executable: false});
const signal = new AbortController().signal;

test("a conversation can still download an unchanged private file, and loses access after replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "abot-retained-session-"));
  temporary.push(root);
  const state = join(root, "command-sandbox");
  const open = () => prepareSessionWorkspace(state, root, "one", ".");
  const first = await (await open()).save([change("a.txt", "original")], signal);
  const version = first.fileVersions!.get("a.txt")!;
  const requested = new Map([["a.txt", {sha256: digest("original"), version}]]);
  await (await open()).save([change("b.txt", "later")], signal);
  expect([...(await readRetainedSessionFiles(state, "one", requested))]).toEqual([["a.txt", "original"]]);
  expect((await readRetainedSessionFiles(state, "two", requested)).size).toBe(0);
  await discardSandboxSessionFiles(root, "one");
  await (await open()).save([change("a.txt", "original")], signal);
  expect((await readRetainedSessionFiles(state, "one", requested)).size).toBe(0);
});

test("private files survive later requests from the same session and refuse concurrent overwrites", async () => {
  const root = await mkdtemp(join(tmpdir(), "abot-private-session-"));
  temporary.push(root);
  const state = join(root, "command-sandbox");
  const open = (id = "one") => prepareSessionWorkspace(state, root, id, ".");
  const a = await open(), b = await open(), c = await open();
  await a.save([change("a.txt", "first")], signal);
  await b.save([change("b.txt", "second")], signal);
  await expect(c.save([change("a.txt", "stale")], signal)).rejects.toThrow("sandbox_session_changed");
  expect([...(await open()).workspace.baseline.files.keys()].sort()).toEqual(["a.txt", "b.txt"]);
  expect((await open("two")).workspace.baseline.files.size).toBe(0);
  await (await open("two")).save([change("unrelated.txt", "other session")], signal);
  await discardSandboxSessionFiles(root, "one");
  expect((await open()).workspace.baseline.files.size).toBe(0);
  expect((await open("two")).workspace.baseline.files.get("unrelated.txt")?.text).toBe("other session");
  expect(await listSandboxReviews(state)).toHaveLength(1);
});

test("projectless output respects protected paths, virtual file types and session deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "abot-private-output-"));
  temporary.push(root);
  const state = join(root, "command-sandbox");
  let live = true;
  const guarded = await prepareSessionWorkspace(state, root, "one", ".", async () => {
    if (!live) throw new Error("session_deleted");
  });
  await expect(guarded.save([change(".env", "synthetic")], signal)).rejects.toThrow("sandbox_review_path");
  await expect(guarded.save([change("dir", "text"), change("dir/file", "text")], signal)).rejects.toThrow("sandbox_review_path");
  live = false;
  await expect(guarded.save([change("after.txt", "late")], signal)).rejects.toThrow("session_deleted");
  expect(await listSandboxReviews(state)).toEqual([]);
});
