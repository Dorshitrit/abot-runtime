import { link, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createFileSessionStore } from "../adapters/file-session-store.js";
import * as associations from "../agents/session-association.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { prepareSessionHistory } from "../capabilities/session-history/request.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { createProjectFixture } from "./support/project-fixture.js";

const authority = resolveRequestExecutionPolicy("execution-agent-v1").authority;
const seed = { requestId: "request", sessionId: "current", executionPolicySelection: {
  policy: "execution-agent-v1", primaryProfileId: "reader", source: "model_profile",
} } as const;
const host = { executionAuthority: { toolPermissionMode: "full_access" as const, executionId: "invoke" } };
const search = { mode: "search", query: "needle" };
type Binding = Parameters<typeof prepareSessionHistory>[0];

function resources() {
  const value = new RequestToolResources();
  onTestFinished(() => value.dispose());
  return value;
}

async function setup() {
  const { close, config } = await createProjectFixture();
  onTestFinished(close);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const sessionsDir = config.paths.sessionsDir;
  const store = createFileSessionStore({ sessionsDir });
  await store.appendMessage("current", "user", "current needle");
  await store.appendMessage("other", "user", "private needle", { requestId: "prior" });
  const request = resources();
  const input = { config, seed, source: store.sessionHistory!, state: request.state, resumed: false, authority, automation: false };
  const register = vi.fn<NonNullable<Binding["registerCitationResolver"]>>();
  const tool = (await prepareSessionHistory({ ...input, registerCitationResolver: register }))!;
  const find = async () => {
    const response = await tool.implementation(search, host);
    expect(response.ok).toBe(true);
    return JSON.parse(response.content).matches;
  };
  async function restore(override: Partial<Binding> = {}) {
    const restored = resources();
    restored.restore(request.snapshot());
    const result = await prepareSessionHistory({
      ...input, currentProfile: { policy: "execution-agent-v1" }, resumed: true, state: restored.state, ...override,
    });
    restored.assertRestoredStateClaimed();
    return result;
  }
  return { input, request, sessionsDir, tool, find, restore, store, register };
}

it("resolves only issued hits and returned messages, never unread page cursors or foreign references", async () => {
  const { input, register, find, restore, store, tool } = await setup();
  await store.updateSessionTitle("other", "Private title");
  await store.appendMessage("other", "assistant", "An answer", { requestId: "prior" });
  for (let i = 0; i < 4; i++) await store.appendMessage("other", "user", "More " + i);
  const resolve = register.mock.calls[0]![0];
  const hit = (await find())[0];
  expect(await resolve(hit.reference)).toEqual({
    sessionId: "other", messageId: "1", requestId: "prior", createdAt: Date.parse(hit.createdAt), title: "Private title",
  });
  const page = await tool.implementation({ mode: "read", reference: hit.reference }, host);
  expect(page.content).not.toMatch(/Private title|sessionId|messageId|requestId/);
  const { messages, newer } = JSON.parse(page.content);
  expect(messages[0].reference).toBe(hit.reference);
  expect(await resolve(messages[1].reference)).toMatchObject({ messageId: "2", requestId: "prior" });
  expect(newer).toBeTruthy();
  expect(await resolve(newer)).toBeUndefined();
  const next = JSON.parse((await tool.implementation({ mode: "read", reference: newer }, host)).content);
  expect(await resolve(next.messages[0].reference)).toMatchObject({ messageId: "6" });
  expect(await resolve(next.older)).toBeUndefined();
  expect(await resolve("other")).toBeUndefined();
  await restore({ registerCitationResolver: register });
  expect(await register.mock.calls[1]![0](messages[1].reference)).toMatchObject({ messageId: "2" });
  await prepareSessionHistory({ ...input, state: resources().state, registerCitationResolver: register });
  expect(await register.mock.calls[2]![0](hit.reference)).toBeUndefined();
  await restore({ registerCitationResolver: register, currentProfile: {
    policy: "execution-agent-v1", plugins: { deny: ["session_history"] },
  } });
  expect(register).toHaveBeenCalledTimes(3);
});

it("keeps opaque page references only for the bound request, including approval restore", async () => {
  const { request, find, restore, tool, input } = await setup();
  const matches = await find();
  expect(matches).toEqual([{ role: "user", snippet: "private needle", reference: expect.any(String), createdAt: expect.any(String) }]);
  const read = { mode: "read", reference: matches[0].reference };
  expect(JSON.stringify(request.snapshot())).not.toContain("needle");
  const resumed = (await restore())!;
  expect((await resumed.implementation(read, host)).content).toContain("private needle");
  const fresh = (await prepareSessionHistory({ ...input, state: resources().state }))!;
  expect(await fresh.implementation(read, host)).toMatchObject({ ok: false });
  expect(await tool.implementation({ ...read, reference: "other" }, host)).toMatchObject({ ok: false });
  expect(await restore({ seed: { ...seed, requestId: "replacement" } })).toBeUndefined();
  expect(await restore({ currentProfile: { policy: "supervisor-worker-v1" } })).toBeUndefined();
  expect(await restore({ currentProfile: { policy: "execution-agent-v1", plugins: { deny: ["session_history"] } } })).toBeUndefined();
});

it("refuses an agent request inferred from a legacy reply when resolving a citation", async () => {
  const { find, tool, register, store, sessionsDir } = await setup();
  await store.appendMessage("other", "assistant", "Legacy reply");
  const record = (await store.getSessionById("other"))!;
  const requestId = "legacy";
  await writeFile(join(sessionsDir, "other.json"), JSON.stringify({ ...record, requests: [{
    requestId, events: [{ type: "completed", payload: { output: "Legacy reply" } }],
  }] }));
  const reference = (await find())[0].reference;
  const page = JSON.parse((await tool.implementation({ mode: "read", reference }, host)).content);
  const resolve = register.mock.calls[0]![0];
  expect(await resolve(page.messages[1].reference)).toMatchObject({ requestId });
  vi.spyOn(associations, "readAgentAssociations").mockResolvedValue({
    sessionIds: new Set(), requestIds: new Set([requestId]),
  });
  expect(await resolve(page.messages[1].reference)).toBeUndefined();
});

it("does not grant cross-environment, scheduled, agent, automated or unbound access", async () => {
  const { input, tool } = await setup();
  const absent = async (override: Partial<Binding>) => expect(
    prepareSessionHistory({ ...input, state: resources().state, ...override }),
  ).resolves.toBeUndefined();
  await absent({ config: { ...input.config, paths: { ...input.config.paths, sessionsDir: input.config.paths.sharedDir } } });
  await absent({ seed: { ...seed, scheduledExecution: {
    jobId: "job", runId: "run", title: "Scheduled", scheduledAt: "2026-12-13T12:00:00Z", triggerType: "schedule",
  } } });
  await absent({ seed: { ...seed, sessionKind: "spark" } });
  await absent({ automation: true });
  await absent({ resumed: true });
  await absent({ config: { ...input.config, plugins: { enabled: true, deny: ["session_history"] } } });
  const spy = vi.spyOn(associations, "readAgentAssociations");
  spy.mockResolvedValueOnce({ sessionIds: new Set(["current"]), requestIds: new Set() });
  await absent({});
  spy.mockRejectedValueOnce(new Error("unavailable"));
  await absent({});
  expect(await tool.implementation(search)).toMatchObject({ ok: false });
});

it("rechecks current ownership, source identity and deletion after approval", async () => {
  const { find, restore, sessionsDir, store, register } = await setup();
  const read = { mode: "read", reference: (await find())[0].reference };
  const resumed = (await restore({ registerCitationResolver: register }))!;
  const resolve = register.mock.calls[1]![0];
  expect(await resolve(read.reference)).toMatchObject({ sessionId: "other" });
  const denied = async () => {
    expect(await resolve(read.reference)).toBeUndefined();
    await expect(resumed.implementation(read, host)).resolves.toMatchObject({ ok: false });
  };
  const spy = vi.spyOn(associations, "readAgentAssociations");
  spy.mockResolvedValue({ sessionIds: new Set(["other"]), requestIds: new Set() });
  await denied();
  expect(await find()).toEqual([]);
  spy.mockResolvedValue({ sessionIds: new Set(), requestIds: new Set(["prior"]) });
  await denied();
  spy.mockRestore();
  const record = (await store.getSessionById("other"))!;
  const file = join(sessionsDir, "other.json");
  for (const override of [{ kind: "spark" }, { automationOrigin: {} }, { id: "alien" }, { createdAt: "replaced" }]) {
    await writeFile(file, JSON.stringify({ ...record, ...override }));
    await denied();
  }
  await unlink(file);
  await denied();
});

it.skipIf(process.platform === "win32")("rejects replacement with links even if the content still matches", async () => {
  const { find, sessionsDir, tool } = await setup();
  const read = { mode: "read", reference: (await find())[0].reference };
  const path = join(sessionsDir, "other.json");
  const target = join(sessionsDir, "target");
  await link(path, target);
  expect(await tool.implementation(read, host)).toMatchObject({ ok: false });
  await unlink(path);
  await symlink(target, path);
  expect(await tool.implementation(read, host)).toMatchObject({ ok: false });
});
