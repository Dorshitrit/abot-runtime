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
  const prepare = () => prepareRequestToolModules(modules);
  return { modules, root, connect, prepare };
}

test("built plugin only advertises the two declared reads while connected", async () => {
  const f = await fixture();
  expect(await f.prepare()).toEqual([]);
  await f.connect();
  const prepared = await f.prepare();
  expect(prepared.map(m => m.definition.name).sort()).toEqual(["gmail_read_thread", "gmail_search"]);
  for (const module of prepared) {
    expect(module.normalInvocation.operations.map(op => op.effect)).toEqual(["read_only", "mixed"]);
  }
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
    observationMeta: { carryPolicy: "never" }, thread: { messages: [{ plaintextBody: "The meeting starts at ten." }] } } });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://oauth2.googleapis.com/token", "https://gmailmcp.googleapis.com/mcp/v1"]);
  expect(JSON.stringify(result)).not.toContain("credential");
  expect(result.actions).toBeUndefined();
});

const confirmation = "Read thread abc for this Google account?";
const grants = ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "DENY_ONCE"];
const grantLabels = ["Allow once", "Always allow this thread", "Don't allow"];

function mockGoogle(message = confirmation) {
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") return Response.json({
      access_token: "sample-access-credential", token_type: "Bearer", scope: "https://www.googleapis.com/auth/gmail.readonly",
    });
    expect(url).toBe("https://gmailmcp.googleapis.com/mcp/v1");
    const { id, params } = JSON.parse(String(init?.body));
    calls.push(params);
    const result = params.inputResponses ? { resultType: "complete", structuredContent: { id: "abc", messages: [{ id: "def", labelIds: ["INBOX"],
      plaintextBody: "The meeting starts at ten." }] } } : {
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

async function registeredThread(mode: ToolPermissionMode) {
  const f = await fixture();
  await f.connect();
  const gmail = (await f.prepare()).find(module => module.definition.name === "gmail_read_thread")!;
  const registry = createConfiguredToolRegistry(undefined, [gmail]);
  const decide = vi.fn<ToolApprovalController["requestToolApproval"]>(async () => ({ approved: true }));
  let sequence = 0;
  const sessionId = "gmail-test-session";
  const onEvent = vi.fn();
  const executor = createRegisteredToolNormalInvocationExecutor({
    registrations: registry.listNormalInvocations!(), toolRegistry: registry, requestId: "test-read",
    abortSignal: new AbortController().signal, toolPermissionMode: mode, sharedState: { currentSessionId: sessionId },
    nextApprovalId: () => "approval-" + ++sequence, toolApprovalController: { requestToolApproval: decide }, onEvent,
  });
  const handle = (id: string) => executor.operations.find(item => item.operation.operationId === id)!.handle;
  const review = (controls: Record<string, unknown>) => ({ handle: handle("review_gmail_read_thread_access"), controls });
  return { root: f.root, gmail, executor, decide, handle, review, sessionId, onEvent };
}

async function pendingThreadReview(mode: ToolPermissionMode = "full_plus") {
  const host = await registeredThread(mode);
  const calls = mockGoogle();
  const original = { threadId: "abc" };
  const first = await host.executor.execute({ handle: host.handle("read_thread"), controls: original });
  if (first.status !== "executed") throw new Error(first.code);
  const proposals = first.result.data?.proposals;
  expect(first.result.output).toContain("review_gmail_read_thread_access");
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
  const host = await registeredThread("full_plus");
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
  const { executor, handle, decide } = await registeredThread("full_plus");
  const calls = mockGoogle("x".repeat(501));
  const outcome = await executor.execute({ handle: handle("read_thread"), controls: { threadId: "abc" } });
  expect(outcome).toMatchObject({ status: "executed", result: { ok: false, errorCode: "gmail_decision_not_displayable" } });
  expect(decide).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
});
