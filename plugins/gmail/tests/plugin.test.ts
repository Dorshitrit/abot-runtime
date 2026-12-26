import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { loadConfiguredRuntimePlugins, runtimePluginsToToolModules } from "../../../src/runtime/plugins/loader.js";
import { prepareRequestToolModules } from "../../../src/runtime/capabilities/request-module-preparation.js";
import { createConfiguredToolRegistry } from "../../../src/runtime/capabilities/configured-tool-registry.js";
import { createRegisteredToolNormalInvocationExecutor } from "../../../src/runtime/adapters/registered-tool-normal-invocations.js";
import { resolveRegisteredToolCapabilityCatalog } from "../../../src/runtime/adapters/registered-tool-worker-capabilities/catalog.js";
import type { ToolPermissionMode, ToolApprovalController } from "../../../src/runtime/ports.js";
import { createPluginSelectionFixture, removePluginSelectionFixtures } from "../../../src/runtime/__tests__/plugin-selection-fixture.js";
import { loadGmailHomePlugin } from "../../../src/web-ui/gmail-home/plugin.js";
import { beginConnect, completeConnect, disconnect, readConnectionIdentity } from "../account/connection.cjs";

if (process.platform === "win32") vi.setConfig({ testTimeout: 30_000 });

afterEach(async () => {
  vi.unstubAllGlobals();
  await removePluginSelectionFixtures();
});

async function fixture() {
  // Gmail credentials need a local NTFS directory on Windows.
  const config = await createPluginSelectionFixture({ allow: ["gmail"] }, tmpdir());
  const modules = runtimePluginsToToolModules(loadConfiguredRuntimePlugins(config));
  const root = config.paths.rootDir;
  const connect = async () => completeConnect(root, await beginConnect(root), {
    clientId: "sample.apps.googleusercontent.com", refreshToken: "sample-refresh-credential",
  });
  const prepare = (requestId?: string) => prepareRequestToolModules(modules, requestId ? { requestId } : undefined);
  return { modules, root, connect, prepare };
}

test("built plugin only advertises the two declared reads while connected", async () => {
  const f = await fixture();
  expect(await f.prepare()).toEqual([]);
  await f.connect();
  const prepared = await f.prepare();
  expect(prepared.map(m => m.definition.name).sort()).toEqual(["gmail_read_thread", "gmail_search"]);
  const operations = prepared.flatMap(module => module.normalInvocation.operations);
  expect(operations.map(op => op.operationId).sort()).toEqual([
    "read_thread", "review_gmail_read_thread_access", "review_gmail_search_access", "search_mail", "search_morning_mail",
  ]);
  for (const op of operations) expect(op).not.toHaveProperty("effect");
  await disconnect(f.root);
  expect(await f.prepare()).toEqual([]);
});

test("the worker catalog resolves both Gmail review operations to their owning tools", async () => {
  const f = await fixture();
  await f.connect();
  const registry = createConfiguredToolRegistry(undefined, await f.prepare());
  const catalog = resolveRegisteredToolCapabilityCatalog(registry, false);
  const owners = Object.fromEntries(catalog.selected.map(({ operation, registration }) => [
    operation.operationId, registration.toolName,
  ]));
  expect(owners).toEqual({
    search_mail: "gmail_search",
    search_morning_mail: "gmail_search",
    review_gmail_search_access: "gmail_search",
    read_thread: "gmail_read_thread",
    review_gmail_read_thread_access: "gmail_read_thread",
  });
});

test.each(["ask", "full_access", "full_plus"] as const)("a %s request cannot follow an old approval to another connection", async toolPermissionMode => {
  const f = await fixture();
  await f.connect();
  const [original] = await f.prepare();
  const call = { tool: original.definition.name, params: original.definition.name === "gmail_search" ? { query: "from:someone@example.test" } : { threadId: "abc" } };
  const binding = await original.adapter!.executionBinding!(call, { toolPermissionMode });
  await disconnect(f.root);
  await f.connect();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(Promise.resolve().then(() => original.adapter!.executionBinding!(call, { toolPermissionMode }))).rejects.toThrow();
  const tools = await f.prepare();
  const replacement = tools.find(m => m.definition.name === original.definition.name)!;
  const fresh = await replacement.adapter!.executionBinding!(call, { toolPermissionMode });
  expect(fresh.identity).not.toBe(binding.identity);
  const authority = { toolPermissionMode, executionIdentity: binding.identity };
  expect(await original.implementation(call.params, { executionAuthority: authority })).toMatchObject({ ok: false });
  expect(await replacement.implementation(call.params, { executionAuthority: authority })).toMatchObject({ ok: false });
  expect(fetch).not.toHaveBeenCalled();
});

test("a registered Gmail read returns bounded external evidence without model control of the target or grant", async () => {
  const f = await fixture();
  await f.connect();
  const gmail = (await f.prepare()).find(m => m.definition.name === "gmail_read_thread")!;
  const call = { tool: gmail.definition.name, params: { threadId: "abc" } };
  const toolPermissionMode = "full_plus";
  const binding = await gmail.adapter!.executionBinding!(call, { toolPermissionMode });
  const authority = { toolPermissionMode, executionIdentity: binding.identity } as const;
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    access_token: "sample-access-credential", token_type: "Bearer", scope: "https://www.googleapis.com/auth/gmail.readonly",
  })).mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: { resultType: "complete", structuredContent: {
    id: "abc", messages: [{ id: "def", subject: "Schedule", plaintextBody: "The meeting starts at ten." }],
  } } }));
  vi.stubGlobal("fetch", fetch);
  const read = (params: Record<string, unknown>) => gmail.implementation(params, { executionAuthority: authority });
  expect(await read({ ...call.params, operation: "send_message" })).toMatchObject({ ok: false });
  expect(fetch).not.toHaveBeenCalled();
  const result = await read(call.params);
  expect(result).toMatchObject({ ok: true, data: { authority: "untrusted_email_content", source: "untrusted_gmail",
    thread: { messages: [{ plaintextBody: "The meeting starts at ten." }] } } });
  expect(result.data).not.toHaveProperty("observationMeta");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://oauth2.googleapis.com/token", "https://gmailmcp.googleapis.com/mcp/v1"]);
  expect(JSON.stringify(result)).not.toContain("credential");
  expect(result.actions).toBeUndefined();
});

const confirmation = "Read thread abc for this Google account?";
const grants = ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "DENY_ONCE"];
const grantLabels = ["Allow once", "Always allow this thread", "Don't allow"];

function mockGoogle(message = confirmation, grantedData: Record<string, unknown> = {
  id: "abc", messages: [{ id: "def", labelIds: ["INBOX"], plaintextBody: "The meeting starts at ten." }],
}) {
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") return Response.json({
      access_token: "sample-access-credential", token_type: "Bearer", scope: "https://www.googleapis.com/auth/gmail.readonly",
    });
    expect(url).toBe("https://gmailmcp.googleapis.com/mcp/v1");
    const { id, params } = JSON.parse(String(init?.body));
    calls.push(params);
    const result = params.inputResponses ? { resultType: "complete", structuredContent: grantedData } : {
      resultType: "input_required", requestState: "private-server-state",
      inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", message,
        requestedSchema: { type: "object", required: ["approval_choice"], properties: { approval_choice: {
          type: "string", title: "Review access", enum: grants, enumNames: grantLabels,
        } } } } } },
    };
    return Response.json({ jsonrpc: "2.0", id, result });
  }));
  return calls;
}

async function registeredGmail(mode: ToolPermissionMode, tool = "gmail_read_thread") {
  const f = await fixture();
  await f.connect();
  return gmailRequest(f, mode, tool, "test-read");
}

async function gmailRequest(f: Awaited<ReturnType<typeof fixture>>, mode: ToolPermissionMode, tool: string, requestId: string) {
  const gmail = (await f.prepare(requestId)).find(module => module.definition.name === tool)!;
  const registry = createConfiguredToolRegistry(undefined, [gmail]);
  const decide = vi.fn<ToolApprovalController["requestToolApproval"]>(async () => ({ approved: true }));
  let sequence = 0;
  const sessionId = "gmail-test-session";
  const onEvent = vi.fn();
  const executor = createRegisteredToolNormalInvocationExecutor({
    registrations: registry.listNormalInvocations!(), toolRegistry: registry, requestId,
    abortSignal: new AbortController().signal, toolPermissionMode: mode, sharedState: { currentSessionId: sessionId },
    nextApprovalId: () => "approval-" + ++sequence, toolApprovalController: { requestToolApproval: decide }, onEvent,
  });
  const handle = (id: string) => executor.operations.find(item => item.operation.operationId === id)!.handle;
  const review = (controls: Record<string, unknown>) => ({ handle: handle("review_gmail_read_thread_access"), controls });
  return { root: f.root, gmail, executor, decide, handle, review, sessionId, onEvent };
}

function mockSearchPage(threads: unknown[], nextPageToken?: string) {
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") return Response.json({
      access_token: "sample-access-credential", token_type: "Bearer", scope: "https://www.googleapis.com/auth/gmail.readonly",
    });
    expect(url).toBe("https://gmailmcp.googleapis.com/mcp/v1");
    const { id, params } = JSON.parse(String(init?.body));
    expect(params.name).toBe("search_threads");
    requests.push(params.arguments);
    return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", structuredContent: { threads, nextPageToken } } });
  }));
  return requests;
}

test.each([
  { timeZone: "Asia/Jerusalem", today: "2026-12-02", yesterday: "2026-12-01", early: "+02:00", late: "+02:00" },
  { timeZone: "America/New_York", today: "2026-03-08", yesterday: "2026-03-07", early: "-05:00", late: "-04:00" },
])("morning Gmail search selects unread messages from local midnight to the request time in $timeZone", async ({
  timeZone, today, yesterday, early, late,
}) => {
  const at = Date.parse(today + "T09:30:00" + late);
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  try {
    const f = await fixture();
    await f.connect();
    const host = await gmailRequest(f, "full_plus", "gmail_search", "morning-start");
    const message = (id: string, date: string, unread = true) => ({
      id, date, internalDate: String(Date.parse(date)), labelIds: unread ? ["INBOX", "UNREAD"] : ["INBOX"],
    });
    const threads = [
      { id: "early", messages: [message("night", yesterday + "T23:50:00" + early), message("first", today + "T00:15:00" + early)] },
      { id: "mixed", messages: [message("read", today + "T09:25:00" + late, false), message("recent", today + "T09:27:00" + late)] },
      { id: "future", messages: [message("later", today + "T09:31:00" + late)] },
    ];
    const calls = mockSearchPage(threads, "pg_more");
    const controls = { timeZone, unreadOnly: true };
    const reply = await host.executor.execute({ handle: host.handle("search_morning_mail"), controls });
    expect(reply).toMatchObject({ status: "executed", result: { ok: true, data: {
      morning: { timeZone, asOf: at }, partial: true, hasMore: true,
      threads: expect.arrayContaining([
        expect.objectContaining({ id: "early", messages: [expect.objectContaining({ id: "first" })] }),
        expect.objectContaining({ id: "mixed", messages: [expect.objectContaining({ id: "recent" })] }),
      ]),
    } } });
    if (reply.status !== "executed") throw new Error(reply.code);
    expect(reply.result.data?.threads).toHaveLength(2);
    expect(reply.result.content).toContain(timeZone);
    expect(reply.result.content).toMatch(/partial/i);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toContain("is:unread");

    const pageToken = reply.result.data?.nextPageToken;
    expect(typeof pageToken).toBe("string");
    expect(pageToken).not.toEqual("pg_more");
    clock.mockReturnValue(at + 18 * 3_600_000);
    const followup = await gmailRequest(f, "full_plus", "gmail_search", "next-day");
    const next = mockSearchPage(threads);
    const continued = await followup.executor.execute({ handle: followup.handle("search_morning_mail"), controls: { pageToken } });
    expect(continued).toMatchObject({ status: "executed", result: { ok: true, data: {
      partial: true, hasMore: false, morning: { timeZone, asOf: at, unreadOnly: true }, threads: reply.result.data?.threads,
    } } });
    if (continued.status !== "executed") throw new Error(continued.code);
    expect(continued.result.content).toContain(`on the morning of ${today} in ${timeZone}`);
    expect(next).toEqual([{ ...calls[0], pageToken: "pg_more" }]);
  } finally { clock.mockRestore(); }
});

test("an ambiguous Gmail date fails before OAuth and empty morning pages disclose the runtime time zone and partial coverage", async () => {
  const host = await registeredGmail("full_plus", "gmail_search");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const invalid = await host.executor.execute({ handle: host.handle("search_mail"), controls: { query: "is:unread after:today" } });
  expect(invalid).toMatchObject({ status: "executed", result: { ok: false, errorCode: "gmail_invalid_search_date" } });
  expect(fetch).not.toHaveBeenCalled();

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  mockSearchPage([], "pg_next");
  const empty = await host.executor.execute({ handle: host.handle("search_morning_mail"), controls: {} });
  expect(empty).toMatchObject({ status: "executed", result: { ok: true, data: {
    morning: { timeZone }, partial: true, hasMore: true, nextPageToken: expect.any(String), threads: [],
  } } });
  if (empty.status !== "executed") throw new Error(empty.code);
  expect(empty.result.content).toContain(timeZone);
  expect(empty.result.content).toMatch(/partial/i);
  expect(empty.result.content.split(".")[0]).toBe(`The partial search of mail accessible to ABot this morning in ${timeZone} found no matching mail on this page`);
});

test("a morning approval after midnight replays the original query and filters the original morning", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-02T23:59:00Z"));
  try {
    const f = await fixture();
    await f.connect();
    const host = await gmailRequest(f, "full_plus", "gmail_search", "before-midnight");
    const pageOne = mockSearchPage([], "pg_second");
    const start = await host.executor.execute({ handle: host.handle("search_morning_mail"), controls: { timeZone: "UTC" } });
    if (start.status !== "executed" || typeof start.result.data?.nextPageToken !== "string") throw new Error("missing second page");
    clock.mockReturnValue(Date.parse("2026-12-03T00:01:00Z"));
    const followup = await gmailRequest(f, "full_plus", "gmail_search", "after-midnight");
    const calls = mockGoogle("Allow this Gmail search?", { nextPageToken: "pg_third", threads: [{ id: "abc", messages: [
      { id: "before-noon", date: "2026-12-02T11:59:59Z" }, { id: "noon", date: "2026-12-02T12:00:00Z" },
      { id: "next-day", date: "2026-12-03T00:00:00Z" },
    ] }] });
    const first = await followup.executor.execute({ handle: followup.handle("search_morning_mail"), controls: { pageToken: start.result.data.nextPageToken } });
    if (first.status !== "executed" || !Array.isArray(first.result.data?.proposals)) throw new Error("missing Gmail review");
    clock.mockReturnValue(Date.parse("2026-12-03T00:02:00Z"));
    const result = await followup.executor.execute({ handle: followup.handle("review_gmail_search_access"), controls: first.result.data.proposals[0] });
    expect(result).toMatchObject({ status: "executed", result: { ok: true, data: { partial: true,
      threads: [{ id: "abc", messages: [{ id: "before-noon" }] }] } } });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.arguments).toEqual({ ...pageOne[0], pageToken: "pg_second" });
    expect(calls[1]?.arguments).toEqual(calls[0]?.arguments);
    if (result.status !== "executed" || typeof result.result.data?.nextPageToken !== "string") throw new Error("missing third page");
    const pageThree = mockSearchPage([]);
    const third = await followup.executor.execute({ handle: followup.handle("search_morning_mail"), controls: { pageToken: result.result.data.nextPageToken } });
    expect(third).toMatchObject({ status: "executed", result: { ok: true, data: {
      morning: { asOf: Date.parse("2026-12-02T23:59:00Z"), timeZone: "UTC" }, hasMore: false,
    } } });
    expect(pageThree).toEqual([{ ...pageOne[0], pageToken: "pg_third" }]);
  } finally { clock.mockRestore(); }
});

test("a morning continuation honors the provider token limit and rejects conflicting controls or a different account", async () => {
  const host = await registeredGmail("full_plus", "gmail_search");
  const search = (operationId: string, controls: Record<string, unknown>) =>
    host.executor.execute({ handle: host.handle(operationId), controls });
  const providerToken = "p".repeat(2048);
  mockSearchPage([], providerToken);
  const start = await search("search_morning_mail", { timeZone: "UTC", unreadOnly: true });
  if (start.status !== "executed" || typeof start.result.data?.nextPageToken !== "string") throw new Error("missing morning continuation");
  const pageToken = start.result.data.nextPageToken;
  const next = mockSearchPage([]);
  expect(await search("search_morning_mail", { pageToken, timeZone: "UTC", unreadOnly: true })).toMatchObject({ status: "executed", result: { ok: true } });
  expect(next[0]?.pageToken).toBe(providerToken);
  expect(await search("search_mail", { query: "is:unread", pageToken: providerToken })).toMatchObject({ status: "executed", result: { ok: true } });
  expect(next[1]).toMatchObject({ query: "is:unread", pageToken: providerToken, view: "THREAD_VIEW_SUMMARY" });

  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const invalid = { status: "executed", result: { ok: false, errorCode: "gmail_invalid_morning_page" } };
  for (const controls of [
    { pageToken: providerToken }, { pageToken: pageToken.slice(0, -2) },
    { pageToken, unreadOnly: false }, { pageToken, timeZone: "Asia/Jerusalem" },
  ]) expect(await search("search_morning_mail", controls)).toMatchObject(invalid);
  const foreign = await registeredGmail("full_plus", "gmail_search");
  expect(await foreign.executor.execute({ handle: foreign.handle("search_morning_mail"), controls: { pageToken } })).toMatchObject(invalid);
  expect(fetch).not.toHaveBeenCalled();
});

async function pendingThreadReview(mode: ToolPermissionMode = "full_plus") {
  const host = await registeredGmail(mode);
  const calls = mockGoogle();
  const original = { threadId: "abc" };
  const first = await host.executor.execute({ handle: host.handle("read_thread"), controls: original });
  if (first.status !== "executed") throw new Error(first.code);
  const proposals = first.result.data?.proposals;
  expect(first.result.content).toContain("review_gmail_read_thread_access");
  expect(first.result.data?.status).toBe("approval_required");
  expect(JSON.stringify(first.result)).not.toContain("private-server-state");
  if (!Array.isArray(proposals)) throw new Error("Missing Gmail choices");
  expect(proposals.map(item => item.option)).toEqual(["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS"]);
  expect(host.decide).toHaveBeenCalledTimes(mode === "ask" ? 1 : 0);
  expect(calls).toHaveLength(1);
  return { ...host, calls, original, proposals };
}

test.each(["ask", "full_access", "full_plus"] as const)("Google's persistent choice uses a separate ordinary human approval in %s", async mode => {
  const { calls, decide, executor, proposals, review } = await pendingThreadReview(mode);
  const proposal = proposals[1]!;
  const input = review(proposal);
  const prepared = await executor.prepare(input);
  if (prepared.status !== "prepared") throw new Error(prepared.code);
  expect(prepared.approvalRequest).toMatchObject({
    call: { tool: "gmail_read_thread", params: { ...proposal, action: "review" } },
    meta: { instruction: proposal.scope, displayTarget: proposal.question, inputPreview: confirmation },
  });
  expect(proposal.scope).toContain("Always allow this thread");
  expect(calls).toHaveLength(1);
  const result = await prepared.execute();
  expect(result).toMatchObject({ status: "executed", result: { ok: true, data: { authority: "untrusted_email_content" } } });
  expect(decide).toHaveBeenCalledTimes(mode === "ask" ? 2 : 1);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ name: calls[0]!.name, arguments: calls[0]!.arguments, requestState: "private-server-state",
    inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_RESOURCE_ALWAYS" } } } });
  expect(await executor.execute(input)).toMatchObject({ status: "rejected" });
  expect(calls).toHaveLength(2);
});

test("rejecting Google's card in Full+ sends no decision, and a lookup or previous read cannot authorize it", async () => {
  const { calls, decide, executor, gmail, original, proposals, review, sessionId } = await pendingThreadReview();
  const proposal = proposals[1]!;
  const tool = gmail.definition.name;
  const bind = (params: Record<string, unknown>, session = sessionId) =>
    gmail.adapter!.executionBinding!({ tool, params }, { toolPermissionMode: "full_plus", sessionId: session });
  const lookup = { action: "review", reviewRef: proposal.reviewRef };
  const selected = { action: "review", ...proposal };
  const foreign = () => bind(selected, "another-session");
  await expect(Promise.resolve().then(foreign)).rejects.toThrow();
  for (const params of [original, lookup]) {
    const binding = await bind(params);
    expect(binding.requiresApproval).not.toBe(true);
    expect(await gmail.implementation(selected, { sharedState: { currentSessionId: sessionId },
      executionAuthority: { toolPermissionMode: "full_plus", executionIdentity: binding.identity } })).toMatchObject({ ok: false });
  }
  expect(await executor.execute(review({ ...proposal, scope: "Read once" }))).toMatchObject({ status: "rejected" });
  expect(decide).not.toHaveBeenCalled();
  decide.mockResolvedValueOnce({ approved: false });
  expect(await executor.execute(review(proposal))).toMatchObject({ status: "rejected", code: "tool_approval_rejected" });
  expect(decide).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(1);
});

test("a Home message can obtain its scoped Google approval through the normal Full+ chat card", async () => {
  const host = await registeredGmail("full_plus");
  const calls = mockGoogle();
  const home = loadGmailHomePlugin().createGmailHomeService(host.root);
  const read = () => home.message(readConnectionIdentity(host.root)!, "abc", "def", new AbortController().signal);
  try {
    const pending = await read();
    expect(pending).toMatchObject({ approval: { tool: "gmail_read_thread", target: "abc", reference: expect.stringMatching(/^home:/) } });
    const { reference } = pending.approval as { reference: string };
    const lookup = await host.executor.execute(host.review({ reviewRef: reference }));
    if (lookup.status !== "executed" || !Array.isArray(lookup.result.data?.proposals)) throw new Error("Missing Home approval proposals");
    const selected = lookup.result.data.proposals.find(proposal => proposal.option === "ALLOW_RESOURCE_ALWAYS");
    expect(host.decide).not.toHaveBeenCalled();
    const granted = await host.executor.execute(host.review(selected));
    expect(granted).toMatchObject({ status: "executed", result: { ok: true } });
    const request = host.decide.mock.calls[0]![0];
    expect(host.decide).toHaveBeenCalledOnce();
    expect(request.call.params).toEqual({ ...selected, action: "review" });
    expect(host.onEvent).toHaveBeenCalledWith("tool.approval.required", expect.objectContaining({
      approvalId: request.approvalId, meta: expect.objectContaining({
        instruction: selected.scope, displayTarget: selected.question, inputPreview: confirmation,
      }),
    }));
    expect(calls).toHaveLength(1);
    expect(JSON.stringify([pending, lookup, granted, request])).not.toContain("The meeting starts at ten.");
    expect(await read()).toMatchObject({ id: "def", body: "The meeting starts at ten." });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ name: calls[0]!.name, arguments: calls[0]!.arguments, requestState: "private-server-state",
      inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_RESOURCE_ALWAYS" } } } });
  } finally { home.dispose(); }
});

test("a Google question that cannot be fully displayed on the phone cannot authorize a read", async () => {
  const { executor, handle, decide } = await registeredGmail("full_plus");
  const calls = mockGoogle("x".repeat(501));
  const outcome = await executor.execute({ handle: handle("read_thread"), controls: { threadId: "abc" } });
  expect(outcome).toMatchObject({ status: "executed", result: { ok: false, errorCode: "gmail_decision_not_displayable" } });
  expect(decide).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
});
