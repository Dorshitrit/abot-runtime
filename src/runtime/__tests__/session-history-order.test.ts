import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createSessionHistorySource } from "../../sessions/search/source.js";
import { sessionOperations } from "../capabilities/session-history/operations.js";

// Input order is newest file first. A later, unrelated message determines each file's mtime.
async function searchChatsInFileOrder(matchTimes: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "abot-history-order-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  for (const [index, createdAt] of matchTimes.entries()) {
    const id = `chat-${index}`;
    const path = join(dir, `${id}.json`);
    const modified = new Date(Date.UTC(2026, 6, 20 - index));
    await writeFile(path, JSON.stringify({ id, createdAt: "2026-01-01T00:00:00Z", messages: [
      { id: "1", role: "user", content: `needle ${index}`, createdAt },
      { id: "2", role: "user", content: "unrelated", createdAt: modified.toISOString() },
    ] }));
    await utimes(path, modified, modified);
  }
  const operations = sessionOperations(createSessionHistorySource(dir), {
    runtimeDir: dir, sessionId: "current", requestId: "lookup",
  });
  const result = await operations.search("needle");
  return { operations, ...result! };
}

it("orders hits by the matched message time and keeps each reference bound to its source", async () => {
  const { operations, matches, truncated } = await searchChatsInFileOrder([
    "2026-02-14T12:00:00Z", "2026-02-21T12:00:00Z",
  ]);
  expect(truncated).toBe(false);
  expect(matches.map(hit => hit.snippet)).toEqual(["needle 1", "needle 0"]);
  for (const [index, hit] of matches.entries()) {
    const page = await operations.page(hit.reference);
    expect(page?.messages[0]).toMatchObject({ text: hit.snippet, createdAt: hit.createdAt });
    expect(await operations.resolveCitation(hit.reference)).toMatchObject({ sessionId: `chat-${1 - index}` });
  }
});

it("keeps file order for equal instants and places unparseable message times last", async () => {
  const { matches } = await searchChatsInFileOrder([
    "unknown", "2026-02-21T10:00:00Z", "2026-02-21T12:00:00+02:00", "invalid", "2026-02-21T11:00:00Z",
  ]);
  expect(matches.map(hit => hit.snippet)).toEqual(["needle 4", "needle 1", "needle 2", "needle 0", "needle 3"]);
});

it("sorts only the eight selected hits even when the ninth match has the newest timestamp", async () => {
  const { matches, truncated } = await searchChatsInFileOrder(
    Array.from({ length: 9 }, (_, index) => new Date(Date.UTC(2026, 1, index + 1)).toISOString()),
  );
  expect(truncated).toBe(true);
  expect(matches.map(hit => hit.snippet)).toEqual([7, 6, 5, 4, 3, 2, 1, 0].map(i => `needle ${i}`));
});
