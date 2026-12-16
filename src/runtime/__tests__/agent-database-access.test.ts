import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createAgentDatabase, createAgentTableAccess } from "../../agent-database/index.js";
import { databaseScope } from "../../agent-database/file-store.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";

const notes = {
  kind: "create", requestId: "notes", name: "Notes", columns: [{ name: "Note", type: "text" }],
  rows: [{ Note: "repeat" }, { Note: "repeat" }],
};
const enable = { enabled: true, expectedRevision: 0 };
const disable = { enabled: false, expectedRevision: 1 };
const revoked = { code: "table_access_revoked", status: 403 };
const digest = "a".repeat(64);

async function setup() {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "abot-table-access-"));
  onTestFinished(() => rm(runtimeDirectory, { recursive: true, force: true }));
  const options = { runtimeDirectory, environmentId: "one", withLock: withFileLock };
  const user = createAgentDatabase(options);
  const agent = createAgentTableAccess(options, 1);
  return { options, agent, user, ...databaseScope(options) };
}

test("access is opt-in per environment and disabling revokes reads, writes and retries across restarts", async () => {
  const { options, user, agent } = await setup();
  expect(await user.access()).toEqual({ enabled: false, revision: 0 });
  expect(await readdir(options.runtimeDirectory)).toEqual([]);
  expect(agent).not.toHaveProperty("changeAccess");
  await expect(agent.change(notes)).rejects.toMatchObject(revoked);
  expect(await user.changeAccess(enable)).toEqual({ enabled: true, revision: 1 });
  expect(await user.changeAccess({ ...enable, expectedRevision: 1 })).toEqual({ enabled: true, revision: 1 });
  const other = createAgentTableAccess({ ...options, environmentId: "two" }, 1);
  await expect(other.query({ kind: "catalog" })).rejects.toMatchObject(revoked);
  await agent.change(notes, digest);
  await createAgentDatabase(options).changeAccess(disable);
  await expect(agent.replay(notes.requestId, digest)).rejects.toMatchObject(revoked);
  await expect(agent.change(notes, digest)).rejects.toMatchObject(revoked);
  expect(await user.query({ kind: "catalog" })).toMatchObject({ tables: [{ name: "Notes" }] });
  await user.changeAccess({ ...enable, expectedRevision: 2 });
  await expect(agent.query({ kind: "catalog" })).rejects.toMatchObject(revoked);
  expect(await createAgentTableAccess(options, 3).query({ kind: "catalog" })).toMatchObject({
    tables: [{ name: "Notes" }],
  });
});

test("a pending agent transaction rechecks the setting after acquiring the setting writer's lock", async () => {
  const { options, user } = await setup();
  const locks: string[] = [];
  const editor = createAgentDatabase({
    ...options, withLock(path, action) {
      locks.push(path);
      return withFileLock(path, action);
    },
  });
  await editor.changeAccess(enable);
  const agent = createAgentTableAccess({
    ...options, async withLock(path, action) {
      locks.push(path);
      await editor.changeAccess(disable);
      return withFileLock(path, action);
    },
  }, 1);
  await expect(agent.change(notes)).rejects.toMatchObject(revoked);
  expect(locks).toHaveLength(3);
  expect(new Set(locks).size).toBe(1);
  expect(await user.query({ kind: "catalog" })).toMatchObject({ tables: [] });
  await expect(user.changeAccess(disable)).rejects.toMatchObject({ code: "revision_conflict" });
});

test("corrupt settings fail closed and cannot overwrite human data or an unknown setting", async () => {
  const { user, accessFile, agent, file } = await setup();
  await user.change(notes);
  const saved = await readFile(file);
  for (const invalid of ['{"enabled":"true","revision":1}', '{"enabled":true,"revision":0}', "{", "x".repeat(1025)]) {
    await writeFile(accessFile, invalid);
    await expect(agent.query({ kind: "catalog" })).rejects.toMatchObject({ code: "table_access_invalid" });
    await expect(user.changeAccess(enable)).rejects.toMatchObject({ code: "table_access_invalid" });
    expect(await readFile(accessFile, "utf8")).toBe(invalid);
  }
  expect(await user.query({ kind: "catalog" })).toMatchObject({ tables: [{ name: "Notes" }] });
  expect(await readFile(file)).toEqual(saved);
});

test("the service owns authorship and retains duplicate content, active names and legacy human receipts", async () => {
  const { agent, user, file } = await setup();
  const saved = await user.change(notes);
  const legacy = '{"columns":[{"name":"Note","type":"text"}],"kind":"create","name":"Notes",' +
    '"requestId":"notes","rows":[{"Note":"repeat"},{"Note":"repeat"}]}';
  expect(JSON.parse(await readFile(file, "utf8")).receipts).toEqual([{
    id: notes.requestId, digest: createHash("sha256").update(legacy).digest("hex"), result: saved,
  }]);
  await user.changeAccess(enable);
  await expect(agent.change(notes)).rejects.toMatchObject({ code: "request_conflict" });
  await expect(agent.change({ ...notes, updatedBy: "user" })).rejects.toMatchObject({ code: "unknown_field" });
  await expect(agent.change({ ...notes, requestId: "other", name: " notes " }))
    .rejects.toMatchObject({ code: "duplicate_name" });
  const page = await agent.query({ kind: "rows", tableId: saved.tableId });
  if (!("rows" in page)) throw new Error("Expected rows");
  expect(page.rows).toMatchObject([{ updatedBy: "user" }, { updatedBy: "user" }]);
  const [first, second] = page.rows;
  const column = page.table.columns[0]!.id;
  const change = { kind: "rows", tableId: saved.tableId, schemaRevision: 1, requestId: "edit", actions: [
    { kind: "update", id: first!.id, revision: 1, values: { [column]: "edited" } },
    { kind: "insert", values: { [column]: "repeat" } },
  ] };
  const receipt = await agent.change(change);
  expect(await agent.change(change)).toEqual(receipt);
  await expect(user.change(change)).rejects.toMatchObject({ code: "request_conflict" });
  expect(await user.query({ kind: "rows", tableId: saved.tableId })).toMatchObject({
    table: { updatedBy: "agent" },
    rows: [{ updatedBy: "agent" }, { id: second!.id, updatedBy: "user" }, { updatedBy: "agent" }],
  });
  expect(await user.change(notes)).toEqual(saved);
});

test("logical retries survive removing a table, active projections omit trash and only users can purge", async () => {
  const { user, agent, options } = await setup();
  await user.changeAccess(enable);
  const { tableId } = await agent.change(notes);
  const remove = { kind: "deleteTable", tableId, expectedRevision: 1, requestId: "remove" };
  expect(await agent.replay(remove.requestId, digest)).toBeUndefined();
  const receipt = await agent.change(remove, digest);
  const reopened = createAgentTableAccess(options, 1);
  expect(await reopened.replay(remove.requestId, digest)).toEqual(receipt);
  expect(await reopened.change(remove, digest)).toEqual(receipt);
  await expect(agent.replay(remove.requestId, "b".repeat(64))).rejects.toMatchObject({ code: "request_conflict" });
  expect(await agent.query({ kind: "catalog", search: "repeat" })).toEqual({ tables: [], matches: [], matchCounts: {} });
  const trash = await user.query({ kind: "trash" });
  if (!("items" in trash)) throw new Error("Expected trash");
  const purge = { kind: "purge", target: "table", tableId, id: tableId, requestId: "purge",
    deletedAt: trash.items[0]!.deletedAt };
  await expect(agent.change(purge)).rejects.toMatchObject({ status: 403, code: "table_purge_forbidden" });
  expect(await user.query({ kind: "trash" })).toEqual(trash);
  await user.change(purge);
  expect(await user.query({ kind: "trash" })).toEqual({ items: [] });
});
