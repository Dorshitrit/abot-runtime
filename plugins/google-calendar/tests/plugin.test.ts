import { afterEach, expect, test, vi } from "vitest";
import { createPluginSelectionFixture, removePluginSelectionFixtures } from "../../../src/runtime/__tests__/plugin-selection-fixture.js";
import { prepareRequestToolModules } from "../../../src/runtime/capabilities/request-module-preparation.js";
import { loadConfiguredRuntimePlugins, runtimePluginsToToolModules } from "../../../src/runtime/plugins/loader.js";
import { beginConnect, completeConnect, disconnect } from "../account/connection.cjs";
import { CALENDAR_MCP_RESOURCE, CALENDAR_READ_SCOPES } from "../account/oauth.cjs";

if (process.platform === "win32") vi.setConfig({ testTimeout: 30_000 });
afterEach(async () => { vi.unstubAllGlobals(); await removePluginSelectionFixtures(); });

async function fixture() {
  const config = await createPluginSelectionFixture({ allow: ["google-calendar"] });
  const root = config.paths.rootDir;
  const modules = runtimePluginsToToolModules(loadConfiguredRuntimePlugins(config));
  const prepare = () => prepareRequestToolModules(modules);
  const connect = async () => completeConnect(root, await beginConnect(root), {
    clientId: "fixture.apps.googleusercontent.com", refreshToken: "fixture-refresh",
  });
  return { root, connect, prepare };
}

test("only a connected Calendar exposes the five read-only operations", async () => {
  const f = await fixture();
  expect(await f.prepare()).toEqual([]);
  await f.connect();
  const modules = await f.prepare();
  expect(modules.map(m => m.definition.name).sort()).toEqual([
    "calendar_get_event", "calendar_list_calendars", "calendar_list_events", "calendar_search_events", "calendar_suggest_time",
  ]);
  for (const m of modules) {
    expect(m.normalInvocation.operations).toHaveLength(1);
    expect(m.normalInvocation.operations[0]).not.toHaveProperty("effect");
  }
  await disconnect(f.root);
  expect(await f.prepare()).toEqual([]);
});

test.each(["ask", "full_access", "full_plus"] as const)("a stale %s request cannot read a replacement Calendar", async toolPermissionMode => {
  const f = await fixture();
  await f.connect();
  const original = (await f.prepare()).find(m => m.definition.name === "calendar_get_event")!;
  const call = { tool: original.definition.name, params: { eventId: "selected" } };
  const old = await original.adapter!.executionBinding!(call, { toolPermissionMode });
  await disconnect(f.root);
  await f.connect();
  const replacement = (await f.prepare()).find(m => m.definition.name === original.definition.name)!;
  const fresh = await replacement.adapter!.executionBinding!(call, { toolPermissionMode });
  expect(fresh.identity).not.toBe(old.identity);
  const fetchImpl = vi.fn();
  vi.stubGlobal("fetch", fetchImpl);
  const authority = { toolPermissionMode, executionIdentity: old.identity };
  for (const m of [original, replacement]) expect(await m.implementation(call.params, { executionAuthority: authority })).toMatchObject({ ok: false });
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("registered chat adapter obtains a Calendar-only grant and returns volatile external evidence", async () => {
  const f = await fixture();
  await f.connect();
  const mod = (await f.prepare()).find(m => m.definition.name === "calendar_get_event")!;
  const call = { tool: mod.definition.name, params: { eventId: "selected" } };
  const toolPermissionMode = "full_plus";
  const binding = await mod.adapter!.executionBinding!(call, { toolPermissionMode });
  const authority = { toolPermissionMode, executionIdentity: binding.identity } as const;
  const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({
    access_token: "fixture-calendar-secret", token_type: "Bearer", scope: CALENDAR_READ_SCOPES.join(" "),
  })).mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: {
    id: "selected", summary: "Planning", start: { dateTime: "2027-02-01T12:30:00Z" },
    conferenceData: { access: "private-response" },
  } } }));
  vi.stubGlobal("fetch", fetchImpl);
  const run = (params: Record<string, unknown>) => mod.implementation(params, { executionAuthority: authority });
  expect(await run({ ...call.params, operation: "delete_event" })).toMatchObject({ ok: false });
  expect(fetchImpl).not.toHaveBeenCalled();
  const result = await run(call.params);
  expect(result).toMatchObject({ ok: true, data: { authority: "untrusted_calendar_content",
    event: { id: "selected", title: "Planning" } } });
  expect(result.data).not.toHaveProperty("observationMeta");
  expect(result.actions).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("private-response");
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["https://oauth2.googleapis.com/token", CALENDAR_MCP_RESOURCE]);
});
