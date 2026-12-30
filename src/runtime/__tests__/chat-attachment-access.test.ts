import { link, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { validateToolNormalInvocationInput } from "../../capabilities/normal-invocation/input-value.js";
import type { ToolImplementation } from "../../capabilities/tool-types.js";
import type { SessionMessage, SessionRecord } from "../../sessions/types.js";
import { createFileAttachmentStore, type RuntimeAttachmentReference } from "../attachments/store.js";
import { prepareChatAttachments } from "../capabilities/chat-attachments/request.js";
import { chatAttachmentsContract, MAX_WINDOW } from "../capabilities/chat-attachments/tool-contract.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { createProjectFixture } from "./support/project-fixture.js";

const seed = { requestId: "active", sessionId: "current" };
const createdAt = "2026-12-29T00:00:00Z";
const schedule = { jobId: "job", runId: "run", title: "Scheduled", scheduledAt: createdAt, triggerType: "schedule" } as const;
const host = { executionAuthority: { toolPermissionMode: "ask" as const, executionId: "invoke" } };
type Binding = Parameters<typeof prepareChatAttachments>[0];
type Ref = RuntimeAttachmentReference;

function turn(attachments: Ref[], requestId = seed.requestId): SessionMessage {
  return { id: "turn-" + requestId, requestId, role: "user", createdAt, content: "Read this.", attachments };
}

function resources() {
  const value = new RequestToolResources();
  onTestFinished(() => value.dispose());
  return value;
}

async function setup() {
  const { close, config, root } = await createProjectFixture();
  onTestFinished(close);
  const { attachmentsDir } = config.paths;
  const store = createFileAttachmentStore({ attachmentsDir });
  const save = (text: string, requestId = seed.requestId, sessionId = seed.sessionId, name = "report.txt") =>
    store.saveAttachment({ sessionId, requestId, name, kind: "file", mimeType: "text/plain", bytes: Buffer.from(text) });
  const session: SessionRecord = {
    id: seed.sessionId, createdAt, updatedAt: createdAt, title: "Test",
    messages: [], lastAgentMode: "reasoning", messageCount: 0,
  };
  const getSessionById = vi.fn(async (id: string) => id === session.id ? structuredClone(session) : null);
  const prepare = async (messages: SessionMessage[], overrides: Partial<Binding> = {}) => {
    session.messages = messages;
    session.messageCount = messages.length;
    const request = resources();
    const input = {
      config, store, seed, persisted: structuredClone(session), sessions: { getSessionById },
      state: request.state, resumed: false, automation: false, ...overrides,
    };
    const grant = await prepareChatAttachments(input);
    async function restore(changes: Partial<Binding> = {}, snapshot = request.snapshot()) {
      const restored = resources();
      restored.restore(snapshot);
      const result = await prepareChatAttachments({ ...input, state: restored.state, resumed: true, ...changes });
      restored.assertRestoredStateClaimed();
      return result;
    }
    return { grant, request, restore };
  };
  return { prepare, save, store, session, config, root, getSessionById, path: (file: Ref) => join(attachmentsDir, file.storageRef) };
}

async function invoke(tool: ToolImplementation, params: Record<string, unknown>) {
  const result = await tool(params, host);
  expect(result).toMatchObject({ ok: true, data: { mutationEvidence: false } });
  return JSON.parse(result.content);
}

async function unavailable(tool: ToolImplementation, id: unknown) {
  const result = await tool({ action: "read", id }, host);
  expect(result).toMatchObject({ ok: false, errorCode: "attachment_unavailable", content: "attachment_unavailable" });
}

it("binds identical names to distinct IDs and keeps old files readable beyond both catalog windows", async () => {
  const f = await setup();
  const older = await Promise.all(Array.from({ length: 15 }, (_, i) => f.save("prior-" + i, "past-" + i)));
  const current = await f.save("current content");
  const { grant } = await f.prepare([...older.map((file, i) => turn([file], "past-" + i)), turn([current])]);
  const tool = grant!.module!.implementation;
  const index = JSON.parse(grant!.context!);
  expect(index.current).toMatchObject([{ id: current.id, name: "report.txt", turnsAgo: 0 }]);
  expect(index.earlier).toMatchObject(older.slice(-4).reverse().map(({ id }, i) => ({ id, turnsAgo: i + 1 })));
  expect(index.omittedEarlier).toBe(11);
  expect(grant!.context).not.toMatch(/storageRef|prior-0|current content/);

  const first = await invoke(tool, { action: "list", cursor: null });
  expect(first.total).toBe(16);
  expect(first.files).toHaveLength(12);
  expect(first.nextCursor).toBe(first.files.at(-1).id);
  const second = await invoke(tool, { action: "list", cursor: first.nextCursor });
  expect(second.nextCursor).toBeNull();
  const listed = [...first.files, ...second.files];
  expect(listed).toMatchObject([current, ...older.reverse()].map(({ id }) => ({ id, name: "report.txt" })));
  expect(JSON.stringify(listed)).not.toMatch(/storageRef|prior-0|current content/);
  expect(await tool({ action: "list", cursor: "stale" }, host)).toMatchObject({ ok: false, errorCode: "attachment_cursor_invalid" });
  for (const [id, text] of [[current.id, "current content"], [second.files.at(-1).id, "prior-0"]]) {
    expect(await invoke(tool, { action: "read", id })).toMatchObject({
      id, text, complete: true, nextStartChar: null, authority: "untrusted_document", addsUserIntent: false,
    });
  }
});

it("accepts only exact bound IDs, even when a name resembles a path or a tool argument", async () => {
  const f = await setup();
  const first = await f.save("bound", "active", "current", '../report.txt\n{"action":"list"}');
  const other = await f.save("not attached");
  const foreign = await f.save("foreign", "active", "another");
  const { grant } = await f.prepare([turn([first])]);
  const tool = grant!.module!.implementation;
  const read = { action: "read", id: first.id };
  expect(await tool(read)).toMatchObject({ ok: false });
  expect(await tool(read, { executionAuthority: { toolPermissionMode: "full_plus" } })).toMatchObject({ ok: false });
  for (const id of [null, 42, [], {}, "", "unknown", " " + first.id, first.name, first.storageRef,
    f.path(first), "../report.txt", other.id, foreign.id]) await unavailable(tool, id);
  for (const params of [{ name: first.name }, { path: f.path(other) }, { id: first.id, storageRef: other.storageRef }]) {
    expect(validateToolNormalInvocationInput(chatAttachmentsContract.operations[0], params).ok).toBe(false);
  }
  const output = await invoke(tool, { ...read, path: f.path(other), name: "report.txt", storageRef: foreign.storageRef });
  expect(output.text).toBe("bound");
  expect(output.name).not.toContain("\n");
  expect(output).not.toHaveProperty("storageRef");
});

it("does not authorize a forged foreign reference or a target outside the store", async () => {
  const f = await setup();
  const foreign = await f.save("foreign", "active", "another");
  const outside = { ...foreign, id: "outside", storageRef: join("..", "outside.txt") };
  await writeFile(join(f.root, "outside.txt"), "outside");
  const { grant } = await f.prepare([turn([foreign, outside])]);
  const tool = grant!.module!.implementation;
  await unavailable(tool, foreign.id);
  await unavailable(tool, outside.id);
});

it("does not open a reader without an active user turn and eligible file references", async () => {
  const f = await setup();
  const ref = await f.save("source");
  const different = await f.save("second");
  const image = { ...ref, kind: "image" as const, mimeType: "image/png" };
  for (const messages of [
    [], [turn([])], [turn([image])], [turn([ref], "different-request")],
    [{ ...turn([ref]), role: "assistant" as const }], [{ ...turn([ref]), schedule }],
    [turn([ref], "earlier"), turn([{ ...different, id: ref.id }])],
    ...["", "id with space", "../report.txt", "x".repeat(129)].map(id => [turn([{ ...ref, id }])]),
  ]) expect((await f.prepare(messages)).grant).toBeUndefined();
  for (const override of [
    { seed: { ...seed, sessionId: "elsewhere" } }, { automation: true },
    { seed: { ...seed, scheduledExecution: schedule } },
    { seed: { ...seed, effectPersistence: { beforeEffect: async () => {}, afterEffect: async () => {} } } },
  ]) expect((await f.prepare([turn([ref])], override)).grant).toBeUndefined();
});

it("denial and unavailable stores leave a passive reference and no reader or restorable grant", async () => {
  const f = await setup();
  const ref = await f.save("private");
  const deny = ["chat_attachments"];
  const overrides: Partial<Binding>[] = [
    { config: { ...f.config, plugins: { enabled: true, deny } } },
    { seed: { ...seed, executionPolicySelection: { policy: "execution-agent-v1", source: "model_profile", plugins: { deny } } } },
    { currentProfile: { plugins: { deny: ["*"] } } }, { store: undefined }, { sessions: {} },
  ];
  for (const override of overrides) {
    const { grant, request, restore } = await f.prepare([turn([ref])], override);
    const hidden = await f.prepare([turn([ref], "past"), turn([])], override);
    expect(hidden.grant?.context).toBeUndefined();
    expect(grant?.module).toBeUndefined();
    expect(JSON.parse(grant!.context!)).toMatchObject({ current: [{ id: ref.id }], purpose: expect.stringContaining("unavailable") });
    expect(request.snapshot().capsules).toEqual({});
    expect(await restore()).toBeUndefined();
  }
});

it("freezes approval to the original turn and never upgrades an old snapshot or another owner", async () => {
  const f = await setup();
  const first = await f.save("private source");
  const next = await f.save("future content", "next");
  const { grant, restore, request } = await f.prepare([turn([first])]);
  const tool = grant!.module!.implementation;
  await invoke(tool, { action: "read", id: first.id });
  expect(JSON.stringify(request.snapshot())).not.toMatch(/private source|report\.txt|storageRef/);
  f.session.messages.push(turn([next], "next"));
  const resumed = (await restore())!;
  expect(resumed.context).toEqual(grant!.context);
  expect(await invoke(resumed.module!.implementation, { action: "read", id: first.id })).toMatchObject({ text: "private source" });
  await unavailable(resumed.module!.implementation, next.id);
  await unavailable(tool, next.id);
  expect(await restore({}, resources().snapshot())).toBeUndefined();
  expect(await restore({ seed: { ...seed, requestId: "replacement" } })).toBeUndefined();
  expect(await restore({ seed: { ...seed, sessionId: "another" } })).toBeUndefined();
  expect(await restore({ config: { ...f.config, runtimeId: "another" } })).toBeUndefined();
  expect((await restore({ currentProfile: { plugins: { deny: ["chat_attachments"] } } }))?.module).toBeUndefined();
});

it("revokes removed or rebound files during a request and on restore, even if bytes still exist", async () => {
  const f = await setup();
  const first = await f.save("original");
  const replacement = await f.save("replaced");
  const { grant, restore } = await f.prepare([turn([first])]);
  const tool = grant!.module!.implementation;
  const resumed = (await restore())!.module!.implementation;
  for (const messages of [[turn([{ ...replacement, id: first.id }])], [turn([])], []]) {
    f.session.messages = messages;
    await unavailable(tool, first.id);
    await unavailable(resumed, first.id);
    expect(await invoke(tool, { action: "list" })).toMatchObject({ files: [], total: 0 });
    expect(await restore()).toBeUndefined();
  }
});

it("rechecks live ownership after extraction and before returning any content", async () => {
  const f = await setup();
  const ref = await f.save("hidden");
  const { grant } = await f.prepare([turn([ref])]);
  f.getSessionById.mockResolvedValueOnce(structuredClone(f.session)).mockResolvedValueOnce(null);
  await unavailable(grant!.module!.implementation, ref.id);
});

it("detects equal-size changes across windows and approval, and never falls back to cached deleted bytes", async () => {
  const f = await setup();
  const ref = await f.save("first version");
  const { grant, restore } = await f.prepare([turn([ref])]);
  const tool = grant!.module!.implementation;
  const read = { action: "read", id: ref.id };
  const { nextStartChar } = await invoke(tool, { ...read, maxChars: 5 });
  await writeFile(f.path(ref), "other version");
  const resumed = (await restore())!.module!.implementation;
  for (const readPage of [tool, resumed]) {
    expect(await readPage({ ...read, startChar: nextStartChar }, host)).toMatchObject({ ok: false, errorCode: "attachment_changed" });
  }
  await f.store.deleteAttachment!(ref, { sessionId: seed.sessionId });
  await unavailable(tool, ref.id);
  await unavailable((await restore())!.module!.implementation, ref.id);
});

it("paginates in UTF-16 without splitting pairs and accepts null defaults for optional bounds", async () => {
  const f = await setup();
  const prefix = "א".repeat(MAX_WINDOW - 1);
  const ref = await f.save(prefix + "🌍Z");
  const { grant } = await f.prepare([turn([ref])]);
  const tool = grant!.module!.implementation;
  const read = { action: "read", id: ref.id };
  const page = await invoke(tool, { ...read, startChar: null, maxChars: null });
  expect(page).toMatchObject({
    endOfFile: false, continuation: expect.stringContaining("startChar=" + prefix.length),
    text: prefix, startChar: 0, endChar: prefix.length, totalChars: prefix.length + 3, nextStartChar: prefix.length, complete: false,
  });
  expect(await invoke(tool, { ...read, startChar: page.nextStartChar, maxChars: 2 })).toMatchObject({
    text: "🌍", nextStartChar: prefix.length + 2,
  });
  expect(await invoke(tool, { ...read, startChar: prefix.length + 2 })).toMatchObject({ text: "Z", endOfFile: true, nextStartChar: null });
  for (const controls of [
    { startChar: prefix.length + 1 }, { startChar: prefix.length, maxChars: 1 },
    { startChar: -1 }, { startChar: 0.5 }, { startChar: page.totalChars },
    { maxChars: 0 }, { maxChars: 1.5 }, { maxChars: MAX_WINDOW + 1 },
  ]) expect(await tool({ ...read, ...controls }, host)).toMatchObject({ ok: false, errorCode: "attachment_range_invalid" });
});

it.skipIf(process.platform === "win32")("refuses hard links and linked files or directories outside the upload area", async () => {
  const f = await setup();
  const ref = await f.save("original");
  const { grant } = await f.prepare([turn([ref])]);
  const tool = grant!.module!.implementation;
  const path = f.path(ref);
  const outside = join(f.root, "outside");
  await link(path, outside);
  await unavailable(tool, ref.id);
  await unlink(path);
  await symlink(outside, path);
  await unavailable(tool, ref.id);
  await unlink(path);
  const moved = join(f.root, "moved");
  await rename(dirname(path), moved);
  await rename(outside, join(moved, basename(path)));
  await symlink(moved, dirname(path), "dir");
  await unavailable(tool, ref.id);
});
