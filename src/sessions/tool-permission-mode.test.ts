import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createFileSessionStore } from "../runtime/adapters/file-session-store.js";
import { createInMemorySessionStore } from "../runtime/adapters/in-memory-session-store.js";
import type { RuntimeEnvironmentServices } from "../runtime/composition.js";
import { dispatchLocalServiceCall } from "../runtime/local-host/app-service-dispatch.js";
import { createLocalServiceClients } from "../runtime/local-host/client-services.js";
import { createSessionLifecycleStore, SessionDeletedError } from "../runtime/session/session-lifecycle-store.js";
import { listSessionMetadata } from "./metadata/store.js";
import { sessionToolPermissionMode } from "./tool-permission-mode.js";

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "session-mode-"));
  directories.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe.each(["file", "memory"] as const)("%s session permission mode", (kind) => {
  async function fixture() {
    const base = kind === "memory" ? createInMemorySessionStore() : createFileSessionStore({ sessionsDir: await directory() });
    return createSessionLifecycleStore(base).store;
  }

  test("defaults to Ask, applies an initial selection only on creation, and does not change history", async () => {
    const store = await fixture();
    const original = await store.getOrCreateSession("legacy");
    expect(sessionToolPermissionMode(original)).toBe("ask");
    expect(await store.getSessionSnapshot("legacy")).toMatchObject({ toolPermissionMode: "ask" });
    expect(await store.getOrCreateSession("legacy", { toolPermissionMode: "full_plus" })).toEqual(original);
    const created = await store.getOrCreateSession("chat", { toolPermissionMode: "full_access" });
    expect(created.toolPermissionMode).toBe("full_access");
    await store.appendMessage("chat", "user", "Hello");
    await store.startRequestStream("chat", "turn");
    const active = await store.getSessionById("chat");
    expect(await store.setSessionToolPermissionMode!("chat", "full_plus")).toBe("full_plus");
    expect(await store.getSessionById("chat")).toEqual({ ...active, toolPermissionMode: "full_plus" });
    expect((await store.getSessionSnapshot("chat", { page: { limit: 1 } }))?.toolPermissionMode).toBe("full_plus");
    expect((await store.listSessions()).sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "chat", toolPermissionMode: "full_plus" }),
      expect.objectContaining({ id: "legacy", toolPermissionMode: "ask" }),
    ]));
    await store.clearSessionMessages("chat");
    expect((await store.getSessionSnapshot("chat"))?.toolPermissionMode).toBe("full_plus");
  });

  test("managed clients share the current selection and reject invalid wire values without changing it", async () => {
    const owner = { sessions: await fixture() } as RuntimeEnvironmentServices;
    const call = (method: string, args: readonly unknown[]) => dispatchLocalServiceCall(owner, method, args);
    const first = createLocalServiceClients(call).sessions;
    const second = createLocalServiceClients(call).sessions;
    await expect(call("sessions.getOrCreateSession", ["chat", { toolPermissionMode: "full" }])).rejects.toThrow("invalid_tool_permission_mode");
    expect(await second.getSessionById("chat")).toBeNull();
    await first.getOrCreateSession("chat", { toolPermissionMode: "full_plus" });
    expect((await second.getSessionSnapshot("chat"))?.toolPermissionMode).toBe("full_plus");
    await second.setSessionToolPermissionMode!("chat", "ask");
    await expect(call("sessions.setSessionToolPermissionMode", ["chat", "full"])).rejects.toThrow("invalid_tool_permission_mode");
    expect((await first.getSessionSnapshot("chat"))?.toolPermissionMode).toBe("ask");
  });

  test("serializes selection changes with transcript writes and cannot revive a deleted chat", async () => {
    const store = await fixture();
    const set = store.setSessionToolPermissionMode!;
    expect(await set("chat", "full_plus")).toBeNull();
    expect(await store.getSessionById("chat")).toBeNull();
    await store.getOrCreateSession("chat");
    await Promise.all([set("chat", "full_plus"), store.appendMessage("chat", "assistant", "Hello"), set("chat", "ask")]);
    expect(await store.getSessionSnapshot("chat")).toMatchObject({ toolPermissionMode: "ask", messages: [{ text: "Hello" }] });
    const deleted = store.deleteSession("chat");
    await expect(set("chat", "full_access")).rejects.toBeInstanceOf(SessionDeletedError);
    expect(await deleted).toBe(true);
    expect(await store.getSessionById("chat")).toBeNull();
  });
});

test("old transcript and summary load as Ask without writing a migration, then retain a user change across restart", async () => {
  const sessionsDir = await directory();
  const store = createFileSessionStore({ sessionsDir });
  await store.getOrCreateSession("legacy");
  const transcript = join(sessionsDir, "legacy.json");
  const summary = join(sessionsDir, ".metadata", "legacy.json");
  const metadata = JSON.parse(await readFile(summary, "utf8"));
  delete metadata.summary.toolPermissionMode;
  const legacySummary = JSON.stringify(metadata);
  await writeFile(summary, legacySummary);
  const legacyRecord = await readFile(transcript, "utf8");
  expect(JSON.parse(legacyRecord)).not.toHaveProperty("toolPermissionMode");
  expect((await listSessionMetadata(sessionsDir))[0]?.summary.toolPermissionMode).toBe("ask");
  expect((await store.getSessionSnapshot("legacy"))?.toolPermissionMode).toBe("ask");
  expect(await readFile(summary, "utf8")).toBe(legacySummary);
  expect(await readFile(transcript, "utf8")).toBe(legacyRecord);
  await store.setSessionToolPermissionMode!("legacy", "full_plus");
  const reopened = createFileSessionStore({ sessionsDir });
  expect((await reopened.getSessionSnapshot("legacy"))?.toolPermissionMode).toBe("full_plus");
  expect((await listSessionMetadata(sessionsDir))[0]?.summary.toolPermissionMode).toBe("full_plus");
});

test("a permission edit preserves durable activation and cannot modify a locked automation", async () => {
  const sessionsDir = await directory();
  const store = createFileSessionStore({ sessionsDir });
  await store.getOrCreateSession("chat");
  const activation = await store.requestLifecycle!.startActivation("chat", {
    requestId: "turn", activationId: "running", ownerEpoch: "owner",
  });
  expect(activation.accepted).toBe(true);
  const before = await store.getSessionById("chat");
  await store.setSessionToolPermissionMode!("chat", "full_access");
  expect(await createFileSessionStore({ sessionsDir }).getSessionById("chat")).toEqual({ ...before, toolPermissionMode: "full_access" });
  await store.createAutomationSession!("locked", {
    kind: "automation_node_v1", automationId: "a", runId: "r", nodeId: "n", attemptId: "t",
  });
  await expect(store.setSessionToolPermissionMode!("locked", "full_plus")).rejects.toThrow("automation_session_locked");
});
