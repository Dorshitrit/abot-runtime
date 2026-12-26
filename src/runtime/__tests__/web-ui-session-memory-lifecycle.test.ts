import { expect, onTestFinished, test, vi } from "vitest";
import { createLongTermMemoryController } from "../../web-ui/app/controllers/long-term-memory/controller.js";
// @ts-expect-error Browser controller has no declaration surface.
import { createSessionMemoriesFeature } from "../../web-ui/app/controllers/session-memories.js";

const answer = { requestId: "reply", role: "assistant", text: "A reply" };
const item = { id: "stored", action: "created", requestId: answer.requestId, text: "The fact", position: 40 };
const empty = { pending: false, items: [], failedRequestIds: [] };
const saved = { ...empty, items: [item] };

function setup() {
  const scope = { session: "one", environment: "dev" };
  const client = {
    supportsSessionMemories: vi.fn(() => true),
    listSessionMemories: vi.fn<({ sessionId, signal }: { sessionId: string; signal: AbortSignal }) => Promise<unknown>>(),
  };
  const render = vi.fn();
  const createDialog = vi.fn((_actions: { onOpen(id: string): void; onClose(): void }) => ({ render }));
  const renderMessages = vi.fn();
  const openRecord = vi.fn();
  const feature = createSessionMemoriesFeature({
    client, renderMessages, openRecord, createDialog, viewport: globalThis, documentRoot: {},
    getSessionId: () => scope.session, getEnvironmentId: () => scope.environment,
  });
  onTestFinished(() => feature.reset());
  return { scope, client, render, createDialog, openRecord, renderMessages, feature };
}

test("progress, approval waits and streaming never consume a reply's single lookup", async () => {
  const { client, feature } = setup();
  client.listSessionMemories.mockResolvedValue(saved);
  for (const progress of [{ kind: "tool_approval_request" }, { kind: "user_interaction" }, { streaming: true }])
    feature.sync([{ ...answer, ...progress }]);
  expect(client.listSessionMemories).not.toHaveBeenCalled();
  feature.sync([answer]);
  await Promise.resolve();
  feature.sync([answer]);
  expect(client.listSessionMemories).toHaveBeenCalledOnce();
  expect(feature.receipt("reply")).toMatchObject({ status: "saved", items: [item] });
  expect(feature.receipt("other")).toBeUndefined();
});

test("only pending work triggers retries, then partial and failed receipts are keyed to their own replies", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const { client, feature, renderMessages, openRecord } = setup();
  client.listSessionMemories.mockResolvedValueOnce({ ...empty, pending: true })
    .mockResolvedValueOnce({ ...saved, failedRequestIds: ["reply", "earlier"] })
    .mockResolvedValue(empty);
  feature.sync([answer]);
  await vi.advanceTimersByTimeAsync(0);
  expect(feature.receipt("reply")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(client.listSessionMemories).toHaveBeenCalledTimes(2);
  expect(renderMessages).toHaveBeenCalledOnce();
  expect(feature.receipt("reply")).toMatchObject({ status: "partial", items: [item] });
  expect(feature.receipt("earlier")).toMatchObject({ status: "failed", items: [] });
  feature.open("reply", "stored");
  expect(openRecord).toHaveBeenCalledWith(item);
  feature.refresh();
  await Promise.resolve();
  expect(feature.receipt("reply")).toBeUndefined();
  feature.open("reply", "stored");
  expect(openRecord).toHaveBeenCalledOnce();
});

test("deletion notices are scoped to replies and expire independently of surviving updates", async () => {
  const { client, feature, renderMessages, openRecord } = setup();
  const updated = { ...item, action: "updated" };
  const mixed = { items: [updated], pending: false, failedRequestIds: ["reply"] };
  client.listSessionMemories.mockResolvedValueOnce({ ...empty, deletedRequestIds: ["reply"] })
    .mockResolvedValueOnce({ ...mixed, deletedRequestIds: ["reply"] })
    .mockResolvedValueOnce(mixed);
  feature.sync([answer]);
  await Promise.resolve();
  expect(feature.receipt("reply")).toMatchObject({ status: "deleted", deleted: true, items: [] });
  expect(feature.receipt("other")).toBeUndefined();
  feature.open("reply", item.id);
  expect(openRecord).not.toHaveBeenCalled();
  feature.refresh();
  await Promise.resolve();
  expect(feature.receipt("reply")).toMatchObject({ status: "partial", deleted: true, items: [updated] });
  feature.refresh();
  await Promise.resolve();
  expect(feature.receipt("reply").deleted).toBeUndefined();
  expect(renderMessages).toHaveBeenCalledTimes(3);
});

test("old reads cannot populate another conversation or environment, even with identical request IDs", async () => {
  const { scope, client, feature } = setup();
  let complete!: (result: unknown) => void;
  client.listSessionMemories.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }))
    .mockResolvedValueOnce(empty).mockResolvedValueOnce(saved);
  feature.sync([answer]);
  scope.session = "two";
  feature.sync([answer]);
  expect(client.listSessionMemories.mock.calls[0]![0].signal.aborted).toBe(true);
  complete(saved);
  await Promise.resolve();
  expect(feature.receipt("reply")).toBeUndefined();
  feature.refresh();
  scope.environment = "prod";
  await Promise.resolve();
  expect(feature.receipt("reply")).toBeUndefined();
});

test("a sidebar lookup for another session is independent and cannot overwrite the chat", async () => {
  const { feature, client, createDialog, openRecord, render } = setup();
  client.listSessionMemories.mockResolvedValueOnce(empty).mockResolvedValueOnce(saved);
  feature.sync([answer]);
  feature.show("two");
  await Promise.resolve();
  expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ open: true, items: [item] }));
  expect(client.listSessionMemories.mock.calls.map(([scope]) => scope.sessionId)).toEqual(["one", "two"]);
  expect(feature.receipt("reply")).toBeUndefined();
  createDialog.mock.calls[0]![0].onOpen(item.id);
  expect(openRecord).toHaveBeenCalledWith(item);
  expect(render).toHaveBeenLastCalledWith({ open: false });
  expect(client.listSessionMemories.mock.calls[1]![0].signal.aborted).toBe(true);
});

test.each(["reset", "delete"])("a remote session %s invalidates the open dialog and matching receipts", async change => {
  const { feature, client, render, createDialog, openRecord } = setup();
  client.listSessionMemories.mockResolvedValue(saved);
  feature.sync([answer]);
  feature.show("one");
  await Promise.resolve();
  expect(feature.receipt("reply")).toBeDefined();
  expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ items: [item] }));
  const event = { type: "workspace_changed", environment: "dev", resources: ["sessions"] };
  feature.handleRealtime({ ...event, environment: "prod" });
  feature.handleRealtime({ ...event, resources: ["approvals"] });
  expect(client.listSessionMemories).toHaveBeenCalledTimes(2);
  if (change === "delete") client.listSessionMemories.mockRejectedValue(new Error("session_not_found"));
  else client.listSessionMemories.mockResolvedValue(empty);
  feature.handleRealtime(event);
  await Promise.resolve();
  expect(feature.receipt("reply")).toBeUndefined();
  expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ items: [] }));
  createDialog.mock.calls[0]![0].onOpen(item.id);
  expect(openRecord).not.toHaveBeenCalled();
});

test("leaving chat clears cards before a manual edit or deletion, then returning reads the current version", async () => {
  const { feature, client, renderMessages } = setup();
  client.listSessionMemories.mockResolvedValueOnce(saved).mockResolvedValueOnce(empty);
  feature.sync([answer]);
  await Promise.resolve();
  expect(feature.receipt("reply")).toBeDefined();
  feature.setWorkspace("memory", [answer]);
  expect(feature.receipt("reply")).toBeUndefined();
  expect(renderMessages).toHaveBeenCalledTimes(2);
  feature.setWorkspace("chat", [answer]);
  await Promise.resolve();
  expect(feature.receipt("reply")).toBeUndefined();
  expect(client.listSessionMemories).toHaveBeenCalledTimes(2);
});

test("locate navigates to the record's page by ID and never overwrites a draft or focuses a shifted row", async () => {
  const record = { id: item.id, content: item.text, origin: "manual", tags: [], createdAt: "", updatedAt: "" };
  const listLongTermMemories = vi.fn(async () => ({
    items: [record], total: 41, status: { enabled: true, available: true },
  }));
  const controller = createLongTermMemoryController({
    client: { listLongTermMemories, searchLongTermMemories: vi.fn(), deleteLongTermMemory: vi.fn(),
      createLongTermMemory: vi.fn(), updateLongTermMemory: vi.fn() },
    getEnvironmentId: () => "dev", render: vi.fn(),
  });
  expect(await controller.locate(item.id, 40)).toBe(true);
  expect(listLongTermMemories).toHaveBeenCalledWith(expect.objectContaining({ offset: 40, limit: 20 }));
  controller.beginEdit(item.id);
  expect(await controller.locate("another", 3)).toBe(false);
  expect(controller.snapshot().editor?.recordId).toBe(item.id);
  expect(listLongTermMemories).toHaveBeenCalledOnce();
  controller.cancelEdit();
  expect(await controller.locate("another", 40)).toBe(false);
});
