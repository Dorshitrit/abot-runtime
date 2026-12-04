import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as gmail from "../../gmail/account/connection.cjs";
import * as calendar from "../account/connection.cjs";
import { CALENDAR_MCP_RESOURCE, CALENDAR_READ_SCOPES, getCalendarAccessToken } from "../account/oauth.cjs";
import { createHomeSetup } from "../source/home-setup.js";

const { authorizeCalendar } = createRequire(import.meta.url)("../account/oauth.cjs");
const client = {clientId:"owned.apps.googleusercontent.com",clientSecret:"fixture-secret"};
const credentials = {...client,refreshToken:"fixture-refresh"};
const token = {token_type:"Bearer",access_token:"fixture-access",refresh_token:"fixture-refresh"};
const signal = new AbortController().signal;
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "calendar-account-test-")); });
afterEach(() => rmSync(root, {recursive:true, force:true}));
if (process.platform === "win32") vi.setConfig({ testTimeout:30_000 });

function authorize(scope?: string) {
  const show = vi.fn<(url: string) => void>();
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({...token,scope}));
  const result = authorizeCalendar(client, {
    signal, showAuthorization:show, fetchImpl,
    startCallback: async () => ({redirectUri:"http://127.0.0.1:33333",code:Promise.resolve("test-code"),close:vi.fn()}),
  });
  return {result, show, fetchImpl};
}

it("binds both Google exchanges to the Calendar MCP resource and exactly the granular read scopes", async () => {
  expect(CALENDAR_READ_SCOPES).toEqual([
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    "https://www.googleapis.com/auth/calendar.events.freebusy",
    "https://www.googleapis.com/auth/calendar.events.readonly",
  ]);
  const {result,show,fetchImpl} = authorize([...CALENDAR_READ_SCOPES].reverse().join(" "));
  await expect(result).resolves.toEqual(credentials);
  const url = new URL(show.mock.calls[0]![0]);
  expect(url.origin).toBe("https://accounts.google.com");
  expect(url.searchParams.get("scope")?.split(" ")).toEqual(CALENDAR_READ_SCOPES);
  expect(url.searchParams.get("resource")).toBe(CALENDAR_MCP_RESOURCE);
  expect(url.searchParams.get("include_granted_scopes")).toBe("false");
  expect((fetchImpl.mock.calls[0]![1]?.body as URLSearchParams).get("resource")).toBe(CALENDAR_MCP_RESOURCE);
  fetchImpl.mockClear();
  await expect(getCalendarAccessToken(credentials, signal, fetchImpl)).resolves.toBe(token.access_token);
  const refreshed = fetchImpl.mock.calls[0]![1]?.body as URLSearchParams;
  expect(refreshed.get("scope")).toBe(CALENDAR_READ_SCOPES.join(" "));
  expect(refreshed.get("resource")).toBe("https://calendarmcp.googleapis.com/mcp/v1self");
});

it("refuses broader, partial or unconfirmed initial grants and wider refreshes", async () => {
  for (const scope of [undefined, CALENDAR_READ_SCOPES[0], [...CALENDAR_READ_SCOPES, "https://www.googleapis.com/auth/calendar.events"].join(" ")]) {
    await expect(authorize(scope).result).rejects.toThrow("exactly the read-only Calendar permission");
    if (scope) await expect(getCalendarAccessToken(credentials, signal, async () => Response.json({...token,scope}))).rejects.toThrow("read-only");
  }
  await expect(getCalendarAccessToken(credentials, signal, async () => Response.json(token))).resolves.toBe(token.access_token);
});

it("isolates both identities, disconnects in-flight and pending Calendar work while Gmail stays connected", async () => {
  await gmail.completeConnect(root, await gmail.beginConnect(root), credentials);
  await calendar.completeConnect(root, await calendar.beginConnect(root), credentials);
  const active = await calendar.inspectConnection(root);
  if (!active.connected) throw new Error("Expected Calendar connection");
  const gmailAccount = await gmail.inspectConnection(root);
  expect(gmailAccount).toMatchObject({connected:true,identity:expect.not.stringMatching(active.identity)});
  expect(readdirSync(join(root, ".runtime")).sort()).toEqual(["gmail-connection","google-calendar-connection"]);
  const pending = await calendar.beginConnect(root);
  let dispatched!: () => void;
  const started = new Promise<void>(resolve => { dispatched = resolve; });
  const read = calendar.withConnection(root, active.identity, undefined, async () => {
    dispatched(); return new Promise<string>(() => {});
  });
  const rejected = expect(read).rejects.toThrow("calendar_connection_changed");
  await started;
  await calendar.disconnect(root);
  await rejected;
  await expect(calendar.completeConnect(root,pending,credentials)).rejects.toThrow("calendar_connection_changed");
  expect(await calendar.inspectConnection(root)).toEqual({connected:false});
  expect(await gmail.inspectConnection(root)).toEqual(gmailAccount);
});

it("lets only the matching browser attempt finish, persisting its Calendar grant without opening Gmail", async () => {
  const controller = new AbortController();
  let approve!: () => void;
  const setup = createHomeSetup(root, controller.signal, (_client, {signal,showAuthorization}) => {
    showAuthorization("https://accounts.google.com/o/oauth2/v2/auth?state=test");
    return new Promise((resolve,reject) => {
      approve = () => resolve(credentials);
      signal.addEventListener("abort", () => reject(new Error("cancelled")), {once:true});
    });
  });
  const json = {installed:{client_id:client.clientId}};
  try {
    const first = await setup.connect(json);
    await expect(setup.cancel("unrelated-attempt")).rejects.toMatchObject({httpStatus:409});
    await setup.cancel(first.attemptId);
    const second = await setup.connect(json);
    approve();
    await vi.waitFor(async () => expect(await setup.attempt(second.attemptId)).toMatchObject({connected:true,phase:"idle"}));
    expect(await gmail.inspectConnection(root)).toEqual({connected:false});
  } finally { controller.abort(); }
});
