import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { findSessionCandidates } from "./candidates.js";

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "abot-session-search-"));
  dir = join(root, "sessions");
  await mkdir(dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function transcript(content: string, pretty = true) {
  return JSON.stringify({ messages: [{ role: "user", content }] }, null, pretty ? 2 : undefined);
}

test("finds literal multilingual text in pretty and compact records, newest file first", async () => {
  const query = 'שלום Ünicode .* [a-z] {1} | "word" \\ \n\t';
  const text = transcript("before " + query + " אחרי");
  const older = join(dir, "older.json");
  await writeFile(older, text);
  await utimes(older, 1, 1);
  await writeFile(join(dir, "חדש.json"), transcript(query.toLowerCase(), false));
  await writeFile(join(dir, "unrelated.json"), transcript("שלום Ünicode something else"));
  await expect(findSessionCandidates(dir, query)).resolves.toEqual({ ids: ["חדש", "older"], incomplete: false });
  await expect(findSessionCandidates(dir, "ÜNICODE")).resolves.toMatchObject({
    ids: expect.arrayContaining(["older", "חדש", "unrelated"]),
  });
});

test("scans only top-level session JSON and ignores inherited ripgrep settings", async () => {
  const configuration = join(root, "config");
  await writeFile(configuration, "--invalid-option\n");
  vi.stubEnv("RIPGREP_CONFIG_PATH", configuration);
  const text = transcript("--files");
  await writeFile(join(dir, "chat.json"), text);
  await writeFile(join(dir, "chat.json.tmp"), text);
  await writeFile(join(dir, ".hidden.json"), text);
  await writeFile(join(dir, "debug.json"), JSON.stringify({ events: [{ name: "--files" }] }));
  for (const folder of ["subdir", ".metadata"]) {
    await mkdir(join(dir, folder));
    await writeFile(join(dir, folder, "sidecar.json"), text);
  }
  await expect(findSessionCandidates(dir, "--files")).resolves.toEqual({ ids: ["chat"], incomplete: false });
});

test.skipIf(process.platform === "win32")("does not follow file or directory links", async () => {
  const outside = join(root, "outside.json");
  await writeFile(outside, transcript("outside"));
  await symlink(outside, join(dir, "link.json"));
  const link = join(root, "linked-root");
  await symlink(root, link);
  await expect(findSessionCandidates(dir, "outside")).resolves.toEqual({ ids: [], incomplete: false });
  await expect(findSessionCandidates(link, "outside")).resolves.toEqual({ ids: [], incomplete: true });
});

test("distinguishes a genuine miss, unavailable source and caller cancellation", async () => {
  await writeFile(join(dir, "one.json"), transcript("known"));
  await expect(findSessionCandidates(dir, "missing")).resolves.toEqual({ ids: [], incomplete: false });
  await expect(findSessionCandidates(join(root, "missing"), "known")).resolves.toEqual({ ids: [], incomplete: true });
  const stop = new Error("cancelled");
  await expect(findSessionCandidates(dir, "known", AbortSignal.abort(stop))).rejects.toBe(stop);
});
