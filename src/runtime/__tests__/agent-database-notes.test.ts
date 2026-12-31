import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import {
  AGENT_NOTES_DETAILS_LIMIT, AGENT_NOTES_LIMIT, createAgentDatabase, createAgentTableAccess,
} from "../../agent-database/index.js";
import { createFileStore, databaseScope } from "../../agent-database/file-store.js";
import { createTableService } from "../../agent-database/service.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";

const empty = { notes: "", details: "", revision: 0 };
const emptyContext = { notes: "", hasDetails: false, revision: 0 };
const query = { kind: "notes" };
const revoked = { code: "table_access_revoked" };
const edit = (requestId: string, expectedRevision: number, notes: string) =>
  ({ kind: "notes", requestId, expectedRevision, notes });

async function setup() {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "abot-agent-notes-"));
  onTestFinished(() => rm(runtimeDirectory, { recursive: true, force: true }));
  const options = { runtimeDirectory, environmentId: "one", withLock: withFileLock };
  const user = createAgentDatabase(options);
  const agent = createAgentTableAccess(options, 1);
  return { options, user, agent, file: databaseScope(options).file };
}

test("Agent Notes has its own identity even in a legacy database containing that table name", async () => {
  const { user, agent, file, options } = await setup();
  expect(await user.query(query)).toEqual(empty);
  expect(await readdir(options.runtimeDirectory)).toEqual([]);
  const ordinary = await user.change({
    kind: "create", requestId: "ordinary", name: "Agent Notes",
    columns: [{ name: "notes", type: "text" }], rows: [{ notes: "private ordinary row" }],
  });
  const before = await readFile(file);
  expect(await createAgentDatabase(options).query(query)).toEqual(empty);
  expect(await readFile(file)).toEqual(before);
  await user.changeAccess({ enabled: true, expectedRevision: 0 });
  expect(await agent.context(50)).toEqual({ names: ["Agent Notes"], agentNotes: emptyContext });
  const { tableId } = await user.change(edit("user", 0, "personal cell"));
  expect(tableId).not.toBe(ordinary.tableId);
  for (const kind of ["schema", "deleteTable", "rows", "restore", "purge"]) {
    await expect(user.change({ kind, tableId, requestId: kind })).rejects.toMatchObject({ code: "table_not_found" });
  }
  await expect(user.change({ ...edit("mixed", 1, ""), tableId: ordinary.tableId }))
    .rejects.toMatchObject({ code: "unknown_field" });
  await expect(user.query({ ...query, tableId: ordinary.tableId })).rejects.toMatchObject({ code: "unknown_field" });
  expect(await user.query({ kind: "catalog", search: "personal cell" })).toMatchObject({ tables: [], matches: [] });
  expect(await user.query({ kind: "trash" })).toEqual({ items: [] });
  expect(await agent.context(0)).toEqual({ names: [], agentNotes: { notes: "personal cell", hasDetails: false, revision: 1 } });
  expect(await user.query({ kind: "rows", tableId: ordinary.tableId })).toMatchObject({ total: 1 });
});

test("cached projections refresh after edits and clearing, and recheck opt-in on every read", async () => {
  const { user, agent, options, file } = await setup();
  await expect(agent.context(50)).rejects.toMatchObject(revoked);
  await user.changeAccess({ enabled: true, expectedRevision: 0 });
  expect(await agent.context(50)).toEqual({ names: [], agentNotes: emptyContext });
  const request = edit("first", 0, "agent entry");
  const digest = "a".repeat(64);
  const receipt = await agent.change(request, digest);
  expect(await user.query(query)).toMatchObject({ notes: request.notes, revision: 1, updatedBy: "agent" });
  const first = await agent.context(50);
  first.agentNotes.notes = "not saved";
  first.names.push("not saved");
  expect(await agent.context(50)).toEqual({ names: [], agentNotes: { notes: request.notes, hasDetails: false, revision: 1 } });
  const other = createAgentDatabase({ ...options, environmentId: "two" });
  expect(await other.query(query)).toEqual(empty);
  const freshUser = createAgentDatabase(options);
  await freshUser.change(edit("second", 1, "human entry"));
  await expect(agent.change(edit("stale", 1, ""))).rejects.toMatchObject({ code: "revision_conflict" });
  expect((await agent.context(50)).agentNotes).toEqual({ notes: "human entry", hasDetails: false, revision: 2 });
  await user.change(edit("clear", 2, ""));
  expect((await agent.context(50)).agentNotes).toEqual({ notes: "", hasDetails: false, revision: 3 });
  expect(await agent.replay(request.requestId, digest)).toEqual(receipt);
  expect(await agent.change(request, digest)).toEqual(receipt);
  expect(await freshUser.query(query)).toMatchObject({ notes: "", revision: 3, updatedBy: "user" });
  expect(await readFile(file, "utf8")).not.toMatch(/agent entry|human entry/);
  await user.changeAccess({ enabled: false, expectedRevision: 1 });
  await expect(agent.context(50)).rejects.toMatchObject(revoked);
  await expect(agent.change(edit("revoked", 3, "value"))).rejects.toMatchObject(revoked);
  await user.changeAccess({ enabled: true, expectedRevision: 2 });
  await expect(agent.context(50)).rejects.toMatchObject(revoked);
});

test("edits count Unicode code points, preserve whitespace and reject invalid content without truncation", async () => {
  const { user, options, file } = await setup();
  expect(AGENT_NOTES_LIMIT).toBe(800);
  const text = "  א\n" + "🧭".repeat(795) + " ";
  const noop = edit("initial", 0, "");
  expect(await user.change(noop)).toMatchObject({ revision: 0, changed: 0 });
  expect(await createAgentDatabase(options).change(noop)).toMatchObject({ revision: 0, changed: 0 });
  expect(await user.change(edit("exact", 0, text))).toMatchObject({ revision: 1, changed: 1 });
  expect(await user.change(edit("same", 1, text))).toMatchObject({ revision: 1, changed: 0 });
  const before = await readFile(file);
  for (const notes of [text + "!", "a".repeat(801), null, false, {}, undefined]) {
    await expect(user.change({ ...edit("invalid", 1, ""), notes })).rejects.toMatchObject({ code: "invalid_text" });
  }
  expect(await readFile(file)).toEqual(before);
  expect(await user.query(query)).toMatchObject({ notes: text });
  const full = createTableService(createFileStore(options, 256 * 1024));
  await expect(full.change(edit("shorter", 1, "a"))).rejects.toMatchObject({ code: "storage_limit" });
  await expect(full.change(edit("remove", 1, ""))).resolves.toMatchObject({ revision: 2 });
});

test("legacy summary-only snapshots retain their revision and are upgraded on an explicit edit", async () => {
  const { user, agent, file } = await setup();
  await user.changeAccess({ enabled: true, expectedRevision: 0 });
  await user.change(edit("legacy", 0, "original"));
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  delete snapshot.agentNotes.details;
  const legacy = JSON.stringify(snapshot);
  await writeFile(file, legacy);
  expect(await user.query(query)).toMatchObject({ notes: "original", details: "", revision: 1 });
  expect((await agent.context(50)).agentNotes).toEqual({ notes: "original", hasDetails: false, revision: 1 });
  expect(await readFile(file, "utf8")).toBe(legacy);
  const patch = { ...query, requestId: "expand", expectedRevision: 1, details: "more" };
  await agent.change(patch);
  await expect(user.change(edit("stale", 1, ""))).rejects.toMatchObject({ code: "revision_conflict" });
  expect(await user.query(query)).toMatchObject({ notes: "original", details: "more", revision: 2, updatedBy: "agent" });
  await user.change(edit("summary", 2, "new"));
  expect(await agent.change(patch)).toMatchObject({ revision: 2 });
  expect(await agent.query(query)).toMatchObject({ notes: "new", details: "more", revision: 3 });
});

test("full details are available on request only and both fields share one atomic revision", async () => {
  const { user, agent, file, options } = await setup();
  await user.changeAccess({ enabled: true, expectedRevision: 0 });
  expect(AGENT_NOTES_DETAILS_LIMIT).toBe(8_000);
  const details = " \n" + "🧭".repeat(7_997) + " ";
  const first = { ...edit("both", 0, "brief"), details };
  expect(await agent.change(first)).toMatchObject({ revision: 1, changed: 1 });
  expect(await user.query(query)).toMatchObject({ notes: "brief", details, revision: 1 });
  const expected = { names: [], agentNotes: { notes: "brief", hasDetails: true, revision: 1 } };
  expect(await agent.context(50)).toStrictEqual(expected);
  expect(await agent.context(50)).toStrictEqual(expected); // cached
  const before = await readFile(file);
  const patch = { ...query, requestId: "bad", expectedRevision: 1 };
  await expect(user.change(patch)).rejects.toMatchObject({ code: "missing_values" });
  for (const bad of [details + "!", "a".repeat(8_001), null, false, undefined]) {
    await expect(user.change({ ...patch, notes: "partial", details: bad })).rejects.toMatchObject({ code: "invalid_text" });
  }
  expect(await readFile(file)).toEqual(before);
  const full = createTableService(createFileStore(options, 256 * 1024));
  await expect(full.change({ ...patch, notes: "", details: "new" })).rejects.toMatchObject({ code: "storage_limit" });
  await full.change(edit("clear-summary", 1, ""));
  expect(await user.query(query)).toMatchObject({ notes: "", details, revision: 2 });
  expect((await agent.context(50)).agentNotes).toStrictEqual({ notes: "", hasDetails: true, revision: 2 });
  await full.change({ ...query, requestId: "clear-details", expectedRevision: 2, details: "" });
  expect((await agent.context(50)).agentNotes).toStrictEqual({ ...emptyContext, revision: 3 });
  expect(await readFile(file, "utf8")).not.toContain("🧭");
});

test("damaged notes cannot be projected or overwritten by an unrelated edit", async () => {
  const { user, agent, file } = await setup();
  await user.changeAccess({ enabled: true, expectedRevision: 0 });
  await user.change(edit("first", 0, "valid"));
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  for (const patch of [
    { notes: "a".repeat(801) }, { details: "a".repeat(8001) }, { details: null },
    { revision: 0 }, { updatedBy: "other" }, { columns: [] },
    { preferences: { timeZone: "Mars/Olympus" } }, { preferences: { extra: true } }, { sharedWith: [" "] },
  ]) {
    const invalid = JSON.stringify({ ...snapshot, agentNotes: { ...snapshot.agentNotes, ...patch } });
    await writeFile(file, invalid);
    await expect(agent.context(50)).rejects.toMatchObject({ code: "storage_invalid" });
    await expect(user.change({ kind: "create", requestId: "other" })).rejects.toMatchObject({ code: "storage_invalid" });
    expect(await readFile(file, "utf8")).toEqual(invalid);
  }
});

test("preferences belong to the user, survive agent edits and share the same revision and retry receipt", async () => {
  const { user, agent, options, file } = await setup();
  const preferences = { firstName: "דור", timeZone: "Asia/Jerusalem", preferredLanguage: "he", responseStyle: "concise" };
  const sharedWith = ["local:gemma.4"];
  const command = { ...edit("intro", 0, "summary"), details: "private detail", preferences, sharedWith };
  const expected = { changed: 1, revision: 1, tableId: "agent-notes" };
  expect(await user.change(command)).toEqual(expected);
  const reopened = createAgentDatabase(options);
  expect(await reopened.change(command)).toEqual(expected);
  expect(await reopened.query(query)).toMatchObject({ preferences, sharedWith, revision: 1 });
  expect(await reopened.query({ kind: "preferences" })).toStrictEqual({
    preferences: { firstName: "דור", timeZone: "Asia/Jerusalem", preferredLanguage: "he" },
  });
  expect(await createAgentDatabase({ ...options, environmentId: "two" }).query({ kind: "preferences" }))
    .toStrictEqual({ preferences: {} });
  await user.changeAccess({ enabled: true, expectedRevision: 0 });
  for (const patch of [{ preferences: {} }, { sharedWith: [] }]) {
    await expect(agent.change({ ...edit("forbidden", 1, "new summary"), ...patch }))
      .rejects.toMatchObject({ code: "unknown_field" });
  }
  await expect(agent.query({ kind: "preferences" })).rejects.toMatchObject({ code: "invalid_query" });
  const page = await agent.query(query);
  expect(page).not.toHaveProperty("preferences");
  expect(page).not.toHaveProperty("sharedWith");
  const context = (await agent.context(50)).agentNotes;
  expect(context).toStrictEqual({ notes: "summary", hasDetails: true, revision: 1, preferences });
  context.preferences!.firstName = "changed";
  expect((await agent.context(50)).agentNotes.preferences).toEqual(preferences);
  expect(await agent.change(edit("agent", 1, "adjusted"))).toMatchObject({ revision: 2 });
  expect(await user.query(query)).toMatchObject({ preferences, sharedWith, notes: "adjusted", details: "private detail" });
  const reset = { kind: "notes", requestId: "reset", expectedRevision: 1, preferences: {}, sharedWith: [] };
  await expect(user.change(reset)).rejects.toMatchObject({ code: "revision_conflict" });
  await user.change({ ...reset, expectedRevision: 2 });
  expect(await user.query(query)).toMatchObject({ revision: 3, notes: "adjusted", details: "private detail" });
  expect(await readFile(file, "utf8")).not.toMatch(/דור|Jerusalem|local:gemma/);
});

test("only the selected supervisor can read a shared summary and preferences, never details or grant metadata", async () => {
  const { user, agent } = await setup();
  const sa = { policy: "supervisor-worker-v1", profileId: "my-model" } as const;
  const ea = { policy: "execution-agent-v1" } as const;
  const preferences = { preferredLanguage: "fr" };
  await user.change({ kind: "notes", requestId: "new", expectedRevision: 0, preferences, details: "not shared" });
  await expect(agent.personalization(ea)).rejects.toMatchObject(revoked);
  await user.changeAccess({ enabled: true, expectedRevision: 0 });
  expect(await agent.personalization(ea)).toStrictEqual({ preferences, notes: "" });
  expect(await agent.personalization(sa)).toBeUndefined();
  await user.change({ ...edit("share", 1, "summary"), sharedWith: [sa.profileId] });
  expect(await agent.personalization(sa)).toStrictEqual({ preferences, notes: "summary" });
  expect(await agent.personalization({ ...sa, profileId: "MY-MODEL" })).toBeUndefined();
  await user.change({ kind: "notes", requestId: "unshare", expectedRevision: 2, sharedWith: [] });
  expect(await agent.personalization(sa)).toBeUndefined();
  expect(await agent.personalization(ea)).toStrictEqual({ preferences, notes: "summary" });
  await user.changeAccess({ enabled: false, expectedRevision: 1 });
  await expect(agent.personalization(sa)).rejects.toMatchObject(revoked);
});

test("unsupported preferences, extra fields and malformed grants cannot partially replace the note", async () => {
  const { user, file } = await setup();
  await user.change(edit("start", 0, "before"));
  const before = await readFile(file);
  const badPreferences = [{ timeZone: "Mars/Base" }, { timeZone: "+01:00" }, { preferredLanguage: "english" },
    { responseStyle: "whatever" }, { firstName: "a".repeat(56) }, { firstName: "A\nB" }, { extra: "x" }];
  for (const patch of [...badPreferences.map(preferences => ({ preferences })), { sharedWith: ["dup", "dup"] },
    { sharedWith: [null] }, { sharedWith: "model" }]) {
    await expect(user.change({ ...edit("bad", 1, "invalid"), ...patch })).rejects.toMatchObject({ status: 400 });
  }
  expect(await readFile(file)).toEqual(before);
});

test("rendering the Home greeting never rewrites the snapshot even when table trash expires", async () => {
  const { options, file } = await setup();
  let clock = Date.now();
  const store = createTableService(createFileStore(options), () => clock);
  const { tableId } = await store.change({
    kind: "create", requestId: "seed", name: "Work", columns: [{ name: "Task", type: "text" }],
  });
  await store.change({ kind: "deleteTable", requestId: "remove", tableId, expectedRevision: 1 });
  const before = await readFile(file);
  clock += 40 * 86_400_000;
  expect(await store.query({ kind: "preferences" })).toEqual({ preferences: {} });
  expect(await readFile(file)).toEqual(before);
  expect(await store.query({ kind: "trash" })).toEqual({ items: [] });
  expect(await readFile(file)).not.toEqual(before);
});
