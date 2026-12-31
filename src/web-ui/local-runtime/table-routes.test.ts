import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { AGENT_NOTES_DETAILS_LIMIT, AGENT_NOTES_LIMIT } from "../../agent-database/index.js";
import { createModelSetupFixture } from "../../runtime/__tests__/support/model-setup-fixture.js";
import { createRuntimeWebClient } from "../app/services/runtime-web-client.js";
import { resolveWebUiEnvironmentConfig } from "../environment-config.js";
import { LocalRuntimeWebBackend } from "../local-runtime-backend.js";
import { RuntimeEnvironmentRegistry } from "./environment-registry.js";

beforeEach(() => vi.stubEnv("LLM_RUNTIME_DIR", ""));
afterEach(() => vi.unstubAllEnvs());

async function tablesFixture() {
  const rootDir = await mkdtemp(join(tmpdir(), "abot-tables-http-"));
  const configPath = join(rootDir, "runtime.config.json");
  // No model profile, provider, embedding or request runner.
  const profile = { paths: { runtimeDir: "shared-state" } };
  await writeFile(configPath, JSON.stringify({ environment: {
    default: "dev", profiles: { dev: profile, prod: profile },
  } }));
  const options = {
    rootDir, configPath, defaultEnvironmentId: "dev",
    resolveEnvironmentConfig: () => resolveWebUiEnvironmentConfig({ rootDir, configPath }),
  };
  let backend = new LocalRuntimeWebBackend(options);
  const server = createServer((req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    void backend.handleHttp(req, res, path);
  });
  onTestFinished(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await backend.stop();
    await rm(rootDir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const url = origin + "/web-api/runtime/tables/";
  const client = createRuntimeWebClient({
    origin, getEnvironmentId: () => "dev", getConfig: () => ({ backend: "runtime" }),
    fetchImpl: (path, options) => fetch(new URL(String(path), origin), options),
  });
  const post = (path: string, body = '{"kind":"catalog"}', headers: Record<string, string> = {}) =>
    fetch(url + path, { method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body });
  return {
    client, rootDir, configPath, post, url,
    async restart() {
      await backend.stop();
      backend = new LocalRuntimeWebBackend(options);
    },
  };
}

function createNotes() {
  return { kind: "create", requestId: randomUUID(), name: "Notes", columns: [{ name: "Note", type: "text" }] };
}

test("Home reads only greeting fields, even with access off, and options never expose the notes", async () => {
  const { client, post, restart } = await tablesFixture();
  const preferences = { firstName: "Sam", preferredLanguage: "de", timeZone: "Europe/Berlin", responseStyle: "technical" };
  await client.changeTables({ kind: "notes", requestId: randomUUID(), expectedRevision: 0, preferences,
    sharedWith: ["other"], notes: "private summary", details: "personal notes" });
  await restart();
  expect(await client.queryTables({ kind: "preferences" })).toEqual({
    preferences: { firstName: "Sam", preferredLanguage: "de", timeZone: "Europe/Berlin" },
  });
  expect(await client.queryTables({ kind: "preferences" }, "prod")).toEqual({ preferences: {} });
  expect(await client.queryTables({ kind: "personalization-options" })).toEqual({
    supervisors: [], serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  expect((await post("query?environment=dev", JSON.stringify({ kind: "personalization-options", path: "x" }))).status)
    .toBe(400);
  expect(await client.queryTables({ kind: "notes" })).toMatchObject({ preferences, notes: "private summary" });
});

test("a private save cannot cross a concurrent grant or a disable/enable cycle", async () => {
  const { client } = await tablesFixture();
  const draft = { kind: "notes", expectedRevision: 0, privateAtRevision: 0,
    preferences: { firstName: "Private" }, requestId: randomUUID() };
  await client.setTableAccess(true, 0);
  await expect(client.changeTables(draft)).rejects.toMatchObject({ status: 409 });
  await client.setTableAccess(false, 1);
  await expect(client.changeTables(draft)).rejects.toMatchObject({ status: 409 });
  expect(await client.queryTables({ kind: "preferences" })).toEqual({ preferences: {} });
  await client.changeTables({ ...draft, privateAtRevision: 2 });
  expect(await client.queryTables({ kind: "preferences" })).toEqual({ preferences: draft.preferences });
});

test("the sharing picker lists only eligible SA profiles and respects the activated configuration", async () => {
  const fixture = await createModelSetupFixture(tmpdir());
  const registry = new RuntimeEnvironmentRegistry({
    rootDir: fixture.rootDir, configPath: fixture.configPath, defaultEnvironmentId: "prod",
  });
  try {
    const base = await fixture.readModelProfile("default");
    const execution = { policy: "supervisor-worker-v1", tables: "enabled" };
    await fixture.writeModelProfile("default", { ...base, label: "Local SA", execution });
    expect(registry.noteSharingProfiles("prod")).toEqual([{ id: "default", label: "Local SA" }]);
    registry.get("prod");
    await fixture.writeModelProfile("default", { ...base, execution: { policy: "execution-agent-v1" } });
    expect(registry.noteSharingProfiles("prod")).toEqual([{ id: "default", label: "Local SA" }]);
    const fresh = new RuntimeEnvironmentRegistry({
      rootDir: fixture.rootDir, configPath: fixture.configPath, defaultEnvironmentId: "prod",
    });
    expect(fresh.noteSharingProfiles("prod")).toEqual([]);
    await fixture.writeModelProfile("default", { ...base, execution: { policy: "supervisor-worker-v1" } });
    expect(fresh.noteSharingProfiles("prod")).toEqual([]);
    await fresh.stop();
  } finally {
    await registry.stop();
    await fixture.cleanup();
  }
});

test("the fixed note survives a restart and can be edited without enabling model access", async () => {
  const { client, restart } = await tablesFixture();
  const query = { kind: "notes" } as const;
  expect((await client.getTableAccess()).enabled).toBe(false);
  const empty = { notes: "", details: "", revision: 0,
    limits: { notes: AGENT_NOTES_LIMIT, details: AGENT_NOTES_DETAILS_LIMIT } };
  expect(await client.queryTables(query)).toEqual(empty);
  const change = { ...query, notes: "עדכון קצר", details: "לקריאה לפי הצורך", requestId: randomUUID(), expectedRevision: 0 };
  const receipt = await client.changeTables(change);
  await restart();
  expect(await client.changeTables(change)).toEqual(receipt);
  expect(await client.queryTables(query)).toMatchObject({
    notes: change.notes, details: change.details, revision: 1, updatedBy: "user",
  });
  expect(await client.queryTables(query, "prod")).toEqual(empty);
  await expect(client.changeTables({ ...change, requestId: randomUUID(), notes: "old draft" }))
    .rejects.toMatchObject({ status: 409, code: "revision_conflict" });
  await client.changeTables({ ...query, requestId: randomUUID(), expectedRevision: 1, notes: "" });
  expect(await client.queryTables(query)).toMatchObject({ notes: "", details: change.details, revision: 2 });
  await client.changeTables({ ...query, requestId: randomUUID(), expectedRevision: 2, details: "" });
  expect(await client.queryTables(query)).toMatchObject({ ...empty, revision: 3 });
  expect((await client.getTableAccess()).enabled).toBe(false);
});

test("the browser and local API persist a table once and isolate environments sharing a directory", async () => {
  const { client, restart, rootDir } = await tablesFixture();
  const command = createNotes();
  const saved = await client.changeTables(command);
  expect(saved.tableId).toEqual(expect.any(String));
  expect((await readdir(join(rootDir, "shared-state"))).length).toBeGreaterThan(0);
  await restart();
  expect(await client.changeTables(command)).toEqual(saved);
  expect((await client.queryTables({ kind: "catalog" })).tables).toMatchObject([{ id: saved.tableId, name: "Notes" }]);
  expect(await client.queryTables({ kind: "rows", tableId: saved.tableId })).toMatchObject({
    table: { id: saved.tableId, columns: [{ name: "Note" }] }, rows: [],
  });
  await expect(client.changeTables(createNotes())).rejects.toMatchObject({ status: 409, code: "duplicate_name" });
  expect((await client.queryTables({ kind: "catalog" }, "prod")).tables).toEqual([]);
  await expect(client.queryTables({ kind: "rows", tableId: saved.tableId }, "prod"))
    .rejects.toMatchObject({ status: 404 });
  expect((await client.changeTables(createNotes(), "prod")).tableId).not.toEqual(saved.tableId);
});

test("a rejected batch identifies the exact input cell without exposing its value", async () => {
  const { client } = await tablesFixture();
  const change = { ...createNotes(), columns: [{ name: "Cost", type: "number" }],
    rows: [{ Cost: "12" }, { Cost: "wrong-value" }] };
  await expect(client.changeTables(change)).rejects.toMatchObject({
    status: 400, payload: { cell: { index: 1, column: "Cost" }, message: expect.not.stringContaining("wrong-value") },
  });
  expect(await client.queryTables({ kind: "catalog" })).toMatchObject({ tables: [] });
});

test("concurrent browser writes preserve both tables, one receipt per request and server-owned edit stamps", async () => {
  const { client } = await tablesFixture();
  const command = { ...createNotes(), rows: [{ Note: "Initial" }] };
  await expect(client.changeTables({ ...command, updatedBy: "agent" })).rejects.toMatchObject({ status: 400 });
  const [first, second, retry] = await Promise.all([
    client.changeTables(command),
    client.changeTables({ ...createNotes(), name: "Decisions" }),
    client.changeTables(command),
  ]);
  expect(retry).toEqual(first);
  expect(first.tableId).not.toBe(second.tableId);
  expect((await client.queryTables({ kind: "catalog" })).tables).toHaveLength(2);
  const { table, rows } = await client.queryTables({ kind: "rows", tableId: first.tableId });
  expect(table).toMatchObject({ rowCount: 1, updatedBy: "user", revision: 1 });
  expect(rows).toMatchObject([{ updatedBy: "user", revision: 1, values: { [table.columns[0].id]: "Initial" } }]);
});

test("table requests are bounded, same-origin JSON with one explicit configured environment", async () => {
  const { post, url } = await tablesFixture();
  const path = "query?environment=dev";
  expect((await fetch(url + path)).status).toBe(405);
  expect((await post(path, undefined, { "content-type": "text/plain" })).status).toBe(415);
  expect((await post(path, undefined, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  const rejected = await post("change?environment=dev", JSON.stringify(createNotes()), { origin: "https://elsewhere.example" });
  expect(rejected.status).toBe(403);
  expect((await post("query")).status).toBe(400);
  expect((await post("query?environment=")).status).toBe(400);
  expect((await post(path + "&environment=prod")).status).toBe(400);
  expect((await post("query?environment=unknown")).status).toBe(404);
  expect((await post(path, '{"kind":"catalog","environment":"prod"}')).status).toBe(400);
  expect((await post(path, "{")).status).toBe(400);
  expect((await post(path, "a".repeat(4 * 1024 * 1024 + 1))).status).toBe(413);
  const page = await post(path);
  expect(page.headers.get("cache-control")).toContain("no-store");
  expect(await page.json()).toMatchObject({ tables: [] });
});

test("only the same-origin management endpoint changes access for one explicit environment", async () => {
  const { client, post, url, restart } = await tablesFixture();
  const path = "access?environment=dev";
  const enable = JSON.stringify({ enabled: true, expectedRevision: 0 });
  expect((await fetch(url + path)).status).toBe(405);
  expect((await post("access", enable)).status).toBe(400);
  expect((await post(path, enable, { origin: "https://elsewhere.example" })).status).toBe(403);
  expect((await post(path, enable, { "content-type": "text/plain" })).status).toBe(415);
  expect((await post(path, '{"enabled":true}')).status).toBe(400);
  expect((await post(path, '{"enabled":true,"expectedRevision":0,"environment":"prod"}')).status).toBe(400);
  expect((await post("change?environment=dev", enable)).status).toBe(400);
  expect(await client.getTableAccess()).toEqual({ enabled: false, revision: 0 });
  expect(await client.setTableAccess(true, 0)).toEqual({ enabled: true, revision: 1 });
  await restart();
  const response = await post(path, "{}");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ enabled: true, revision: 1 });
  expect(await client.getTableAccess("prod")).toEqual({ enabled: false, revision: 0 });
  await expect(client.setTableAccess(false, 0)).rejects.toMatchObject({ status: 409, code: "revision_conflict" });
  expect(await client.setTableAccess(false, 1)).toEqual({ enabled: false, revision: 2 });
});

test("an unavailable environment path cannot silently redirect a saved table or leak configuration", async () => {
  const { rootDir, client, configPath, post } = await tablesFixture();
  await client.changeTables(createNotes());
  await writeFile(configPath, JSON.stringify({ environment: { profiles: { prod: {} } } }));
  const missing = await post("query?environment=dev");
  expect(missing.status).toBe(503);
  expect(await missing.text()).not.toContain(rootDir);
  await writeFile(configPath, JSON.stringify({ environment: { profiles: { dev: { paths: { runtimeDir: "" } } } } }));
  expect((await post("query?environment=dev")).status).toBe(503);
  await writeFile(configPath, JSON.stringify({ environment: { profiles: { dev: { paths: { runtimeDir: "new" } } } } }));
  expect((await client.queryTables({ kind: "catalog" })).tables).toEqual([]);
});

test("a loaded environment keeps its storage path while a fresh registry reads the saved path", async () => {
  const fixture = await createModelSetupFixture(tmpdir());
  const options = {
    rootDir: fixture.rootDir, configPath: fixture.configPath, defaultEnvironmentId: "prod",
  };
  const registry = new RuntimeEnvironmentRegistry(options);
  let fresh: RuntimeEnvironmentRegistry | undefined;
  try {
    const path = registry.storageDirectory("prod");
    // get() captures the configuration. Starting the background services is unnecessary here.
    const environment = registry.get("prod");
    expect(path).toBe(environment.services.config.paths.runtimeDir);
    const next = await fixture.readConfig();
    next.environment.profiles.prod.paths.runtimeDir = "pending";
    await fixture.writeConfig(next);
    fresh = new RuntimeEnvironmentRegistry(options);
    expect(fresh.storageDirectory("prod")).toBe(join(fixture.rootDir, "pending"));
    expect(registry.storageDirectory("prod")).toBe(path);
    expect(registry.storageDirectory("dev")).toBeUndefined();
  } finally {
    await fresh?.stop();
    await registry.stop();
    await fixture.cleanup();
  }
});
